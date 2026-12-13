/** The office side of a run's questions: yian's ask slot (a flow's `ask` node; a model's `ask_user` is refused), an
 *  `ask_question`'s question, and storing each call's question once until it is answered. */
import { inspectRun, type PendingCall, pendingCalls } from "@ngocbh/yian/run"
import { expect, setDefaultTimeout, test } from "bun:test"
import { isPending, pending, ToolSet } from "@ngocbh/yian/tools"
import { Question } from "@opencorp/protocol"
import { loadRepo } from "../../../src/company/loader.ts"
import {
  Answers,
  ASK_QUESTION_CALL,
  askedQuestion,
  isAskQuestionCall,
  makeAskUser,
  type OnQuestion,
  reply,
  USE_ASK_QUESTION,
} from "../../../src/runtime/questions/ask.ts"
import { INTERRUPTED } from "../../../src/runtime/questions/format.ts"
import { DuplicateKey, NotFound, StoreError, newId, type QuestionRecord } from "../../../src/runtime/store/store.ts"
import { companyTools } from "../../../src/tools/work.ts"
import { EXIT_OK } from "../../../src/runtime/worker/main.ts"
import { ASK_KEYS, AskRefused, type AskRequest, askUserStub, BaseHandlers } from "../../../src/runtime/worker/rpc.ts"
import { isReportedToolError } from "@ngocbh/yian/tools"
import { openStore, question, session, workItem } from "../store/helpers.ts"
import { fakeLlm } from "../../features/chat/helpers.ts"
import { company } from "../../tools/helpers.ts"
import {
  agentFlow,
  base,
  inProcessWorker,
  makeJob,
  officeEnd,
  Pending,
  Recorder,
  waitsOf,
  writeFiles,
} from "../worker/helpers.ts"

setDefaultTimeout(30_000)

const PAGES = [
  { question: "Which db?", header: "DB", options: [{ label: "sqlite", description: "local" }], multi_select: false },
]
const SCHEMA = [{ name: "DB", type: "str", required: true }]
const CALL = "run-1/reply/1/0"
const NODE_CALL = "run-1/sop#0/ask"
/** Who the questions of these tests' sessions are for. */
const TO = { addressee: "ngoc" }

function modelCall(over?: Partial<AskRequest>): AskRequest {
  return {
    question: "Retry or back off?",
    questions: null,
    answer_schema: null,
    title: null,
    node_id: null,
    options: ["Retry", "Back off", "Chat about this"],
    ...over,
  }
}

function askNodeCall(over?: Partial<AskRequest>): AskRequest {
  return {
    question: "",
    questions: PAGES,
    answer_schema: SCHEMA,
    title: "Setup",
    node_id: "sop#0/ask",
    options: null,
    ...over,
  }
}

/** An `OnQuestion` that records the question and returns it answered at once. */
class Desk {
  asked: QuestionRecord[] = []
  answer: unknown
  kind: QuestionRecord["answer_kind"]

  constructor(answer: unknown, kind: QuestionRecord["answer_kind"] = "option") {
    this.answer = answer
    this.kind = kind
  }

  call: OnQuestion = (q) => {
    this.asked.push(q)
    return { ...q, status: "answered", answer: this.answer, answer_kind: this.kind }
  }
}

test("the handler passes composers check, takes an ask node's call and refuses a model's ask_user", async () => {
  const desk = new Desk("B")
  const handler = makeAskUser(session(), "run-1", desk.call, TO)
  // Yian's ask slot hands the request with camelCase fields, adapted to an AskRequest as askUserStub does.
  const tools = new ToolSet({
    ask: (r) =>
      handler(
        {
          question: r.question ?? null,
          questions: r.questions ?? null,
          answer_schema: r.answerSchema ?? null,
          title: r.title ?? null,
          node_id: r.nodeId ?? null,
          options: r.options ?? null,
        },
        r.callId,
      ),
  })
  const refused = await tools.invoke("ask_user", { question: "A or B?" }, { callId: CALL }).catch((e: unknown) => e)
  expect(refused).toBeInstanceOf(AskRefused)
  expect((refused as Error).message).toBe(USE_ASK_QUESTION)
  desk.answer = { DB: "sqlite" }
  const call = askNodeCall()
  expect(
    await tools.invokeTrusted(
      "ask",
      {
        prompt: call.question,
        questions: call.questions,
        answerSchema: call.answer_schema,
        title: call.title,
        nodeId: call.node_id,
      },
      { callId: NODE_CALL },
    ),
  ).toEqual({ DB: "sqlite" })
  expect(desk.asked.map((q) => [q.source, q.call_id, q.addressee])).toEqual([["ask", NODE_CALL, "ngoc"]])
  expect(new Set<string>(ASK_KEYS)).toEqual(new Set(Object.keys(modelCall())))
})

test("the handler answers through the workers stub, and a model's ask_user reads why it is refused", async () => {
  const store = openStore()
  const s = store.createSession(session())
  const answers = new Answers(store)
  const handler = makeAskUser(s, "r1", (q, o) => answers.ask(q, o), TO)
  const rpc = await officeEnd(
    new (class extends BaseHandlers {
      override askUser(_w: unknown, r: AskRequest, callId: string) {
        return handler(r, callId)
      }
    })(),
    { concurrent: true },
  )
  const tools = new ToolSet({ ask: askUserStub(rpc) })
  const refused = await tools.invoke("ask_user", { question: "A or B?" }, { callId: "r1/reply/1/0" }).catch((e) => e)
  expect(isReportedToolError(refused)).toBe(true)
  expect((refused as Error).message).toBe(`error: ${USE_ASK_QUESTION}`)
  expect(store.listQuestions({ sessionId: s.id })).toEqual([])
  const call = askNodeCall({ node_id: "sop#0/ask" })
  const node = { prompt: call.question, questions: call.questions, answerSchema: call.answer_schema, nodeId: call.node_id }
  const ask = () => tools.invokeTrusted("ask", node, { callId: "r1/sop#0/ask" })
  expect(isPending(await ask())).toBe(true)
  const stored = store.listQuestions({ sessionId: s.id })
  expect(stored.map((q) => [q.status, q.call_id, q.addressee])).toEqual([["open", "r1/sop#0/ask", "ngoc"]])
  store.answerQuestion(stored[0]!.id, { DB: "sqlite" }, "option", "office")
  const chosen = { DB: "sqlite" }
  expect(await ask()).toEqual(chosen)
  expect(store.getQuestion(stored[0]!.id)!.status).toBe("consumed")
  // A call whose reply was lost is invoked again and still gets the answer.
  expect(await ask()).toEqual(chosen)
  expect(store.listQuestions({ sessionId: s.id })).toHaveLength(1)
})

test("an ask_question call's question is the model's, flat, of its addressee", () => {
  const s = session({ work_item_id: "01J9ZZZZZZZZZZZZZZZZZZZZZZ" })
  const args = { question: "Retry or back off?", options: ["Retry", "Back off", "Chat about this", "Stop Minh"] }
  const named = { addressee: "kai", askedTo: "@kai", workItemId: s.work_item_id, names: ["minh", "Minh"] }
  const q = askedQuestion(s, "run-1", CALL, args, named)
  expect(q.asked_to).toBe("@kai")
  expect([q.source, q.node_id, q.asker, q.addressee, q.addressee_session, q.session_id, q.run_id, q.call_id]).toEqual([
    "ask_question", null, "minh", "kai", null, s.id, "run-1", CALL,
  ])
  expect([q.work_item_id, q.question, q.options, q.questions, q.answer_schema, q.status]).toEqual([
    s.work_item_id, "Retry or back off?", ["Retry", "Back off"], null, [], "open",
  ])
  expect(Question.parse(q)).toEqual(q)
  // Options in any other shape are dropped, and the question still asks.
  expect(askedQuestion(s, "run-1", CALL, { question: "Fine?", options: { x: 1 } }, { ...TO, askedTo: null, workItemId: null }).options)
    .toEqual([])
})

test("an ask_question call with a blank question or text that is not valid is refused without it", () => {
  const s = session()
  const ask = (args: Record<string, unknown>) => () => askedQuestion(s, "run-1", CALL, args, { ...TO, askedTo: null, workItemId: null })
  for (const question of ["", "   ", null, 7]) {
    expect(ask({ question })).toThrow(new RangeError("the question is blank: write the question to ask"))
  }
  for (const args of [{ question: "Which \ud800?" }, { question: "Which?", options: ["A", "B\ud800"] }]) {
    expect(ask(args)).toThrow(new RangeError("the question and its options must be valid text"))
  }
})

test("a model's ask_user is refused and stores nothing", async () => {
  const { store, sid, answers } = setup()
  const handler = makeAskUser(store.getSession(sid)!, "run-1", (q, o) => answers.ask(q, o), TO)
  const error = await handler(modelCall(), CALL).catch((e: unknown) => e)
  expect(error).toBeInstanceOf(AskRefused)
  expect((error as Error).message).toBe(USE_ASK_QUESTION)
  expect(store.listQuestions({ sessionId: sid })).toEqual([])
})

test("an ask node of a session nobody answers for is refused and stores nothing", async () => {
  const { store, sid, answers } = setup()
  const handler = makeAskUser(store.getSession(sid)!, "run-1", (q, o) => answers.ask(q, o), { addressee: null })
  const error = await handler(askNodeCall(), NODE_CALL).catch((e: unknown) => e)
  expect((error as Error).message).toBe("nobody may answer this session's questions")
  expect(store.listQuestions({ sessionId: sid })).toEqual([])
})

test("an ask node call with an empty question still asks", async () => {
  const { store, sid, answers } = setup()
  const handler = makeAskUser(store.getSession(sid)!, "run-1", (q, o) => answers.ask(q, o), TO)
  expect(isPending(await handler(askNodeCall({ question: "" }), NODE_CALL))).toBe(true)
  expect(store.listQuestions({ sessionId: sid }).map((q) => [q.source, q.question])).toEqual([["ask", ""]])
})

test("an ask node call keeps its node pages and schema", async () => {
  const desk = new Desk({ DB: "sqlite" })
  const got = await makeAskUser(session(), "run-1", desk.call, TO)(askNodeCall(), NODE_CALL)
  expect(got).toEqual({ DB: "sqlite" })
  expect(desk.asked.length).toBe(1)
  const q = desk.asked[0]!
  expect([q.source, q.node_id, q.title, q.question, q.call_id]).toEqual(["ask", "sop#0/ask", "Setup", "", NODE_CALL])
  expect([q.asker, q.addressee, q.addressee_session]).toEqual(["minh", "ngoc", null])
  expect(q.questions![0]!.options[0]!.description).toBe("local")
  expect(q.answer_schema[0]!.name).toBe("DB")
  expect(q.options).toEqual([])
})

const PAGED =
  "id: paged\nname: paged\nnodes:\n  asked:\n    kind: call\n    call: ask\n    input:\n" +
  '      prompt: "Setup"\n      questions:\n        - question: "Which db?"\n          header: DB\n' +
  "          options:\n            - label: sqlite\n          multi_select: true\n" +
  '        - question: "Why?"\n          header: Why\noutput: ${asked.output}\n'

test("an ask node from a real flow stores its pages", async () => {
  const store = openStore()
  const s = store.createSession(session())
  const answers = new Answers(store)
  const b = base()
  writeFiles(b.pin, { "flows/paged.yaml": PAGED })
  const job = makeJob(b, "flows/paged.yaml", { inputs: {} })
  const ask = makeAskUser(s, job.run_id, (q, o) => answers.ask(q, o), TO)
  const handlers = new (class extends Recorder {
    override askUser(_w: unknown, request: AskRequest, callId?: string): unknown {
      this.asked.push(request)
      expect(callId).toBeDefined()
      return ask(request, callId!)
    }
  })()
  const worker = await inProcessWorker(job, handlers)
  expect(await worker.wait()).toBe(EXIT_OK)
  expect(handlers.outcome?.status, String(handlers.outcome?.message)).toBe("waiting")
  const stored = store.listQuestions({ sessionId: s.id })
  expect(stored.map((q) => [q.source, q.call_id, q.status])).toEqual([["ask", `${job.run_id}/asked`, "open"]])
  expect(stored[0]!.questions).toEqual([
    {
      question: "Which db?",
      header: "DB",
      options: [{ label: "sqlite", description: "" }],
      multi_select: true,
      secret: false,
    },
    { question: "Why?", header: "Why", options: [], multi_select: false, secret: false },
  ])
})

test("a carried discussion reaches a model question's answer, and an ask node gets its value as it is", async () => {
  const carried = () => [{ role: "user" as const, text: "before" }]
  const q = askedQuestion(session(), "run-1", CALL, { question: "Which?" }, { ...TO, askedTo: null, workItemId: null })
  expect(reply(new Desk("x", "text").call(q), carried)).toEndWith(
    '[{"role":"note","text":"from an earlier, expired question"},{"role":"user","text":"before"}]',
  )
  const handler = makeAskUser(session(), "run-1", new Desk("x", "text").call, { ...TO, carried })
  expect(await handler(askNodeCall(), NODE_CALL)).toBe("x")
})

test("a malformed request is refused without its values", async () => {
  const desk = new Desk("x")
  const request = askNodeCall({
    questions: [{ question: "sk-SECRET", header: 7, options: [] }],
    title: { sk: "nested" },
  })
  const error = await makeAskUser(session(), "run-1", desk.call, TO)(request, NODE_CALL).then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(TypeError)
  expect((error as Error).name).toBe("TypeError")
  expect((error as Error).message).not.toContain("sk-SECRET")
  expect((error as Error).message).not.toContain("nested")
  expect(desk.asked).toEqual([])
})

/** A store with one session, and `Answers` on it whose log lines go to `lines`. */
function setup() {
  const store = openStore()
  const sid = store.createSession(session()).id
  const lines: string[] = []
  const answers = new Answers(store, { log: (line) => lines.push(line) })
  return { store, sid, answers, lines }
}

/** An `ask_question` to the manager of session `sid`, and the work item it files for them. */
function managerQuestion(sid: string, callId = CALL) {
  const item = workItem({ kind: "question", assignee: "ngocbh" })
  const q = question(sid, { work_item_id: item.id, call_id: callId, addressee: "ngocbh", asked_to: "manager" })
  return { item, q }
}

test("ask stores then blocks until answered and marks consumed", () => {
  const { store, sid, answers } = setup()
  const q = question(sid, { call_id: CALL, addressee: "ngocbh" })
  const first = answers.ask(q)
  expect([first.id, first.status]).toEqual([q.id, "open"])
  expect(store.listQuestions({ sessionId: sid, status: "open" }).map((s) => s.id)).toEqual([q.id])
  store.answerQuestion(q.id, "pg", "text", { person: "ngocbh" })
  const got = answers.ask(question(sid, { call_id: CALL }))
  expect([got.id, got.answer, got.status]).toEqual([q.id, "pg", "consumed"])
  expect(store.getQuestion(q.id)!.status).toBe("consumed")
})

test("a question that goes stale raises", async () => {
  const { store, sid, answers } = setup()
  const ask = makeAskUser(store.getSession(sid)!, "run-1", (q, o) => answers.ask(q, o), TO)
  expect(isPending(await ask(askNodeCall(), NODE_CALL))).toBe(true)
  const q = store.getQuestionByCall(NODE_CALL)!
  answers.closedCall("run-1", NODE_CALL, "cancelled")
  expect(store.getQuestion(q.id)!.status).toBe("stale")
  const error = await ask(askNodeCall(), NODE_CALL).then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toBe(`question ${q.id} expired before it was answered`)
})

test("an ask node asked again finds its stored question", () => {
  const { store, sid, answers } = setup()
  const first = store.addQuestion(question(sid, { source: "ask", node_id: "sop#0/ask", call_id: NODE_CALL }))
  store.answerQuestion(first.id, "kept", "text", "office")
  const got = answers.ask(question(sid, { source: "ask", node_id: "sop#0/ask", call_id: NODE_CALL }))
  expect(got.id).toBe(first.id)
  expect(got.answer).toBe("kept")
  expect(store.listQuestions({ sessionId: sid }).length).toBe(1)
})

test("a work item is stored with its question", () => {
  const { store, sid, answers } = setup()
  const { item, q } = managerQuestion(sid)
  answers.ask(q, { workItem: item })
  const stored = store.listQuestions({ sessionId: sid, status: "open" })
  expect(stored.map((s) => s.work_item_id)).toEqual([item.id])
  expect(store.getWorkItem(item.id)!.status).toBe("open")
})

test("a question that cannot be stored leaves no work item", () => {
  const { store, answers } = setup()
  const { item, q } = managerQuestion("01J9ZZZZZZZZZZZZZZZZZZZZZZ")
  expect(() => answers.ask(q, { workItem: item })).toThrow(NotFound)
  expect(store.getWorkItem(item.id)).toBeUndefined()
})

test("a question that goes stale cancels its work item", () => {
  const { store, sid, answers, lines } = setup()
  const { item, q } = managerQuestion(sid)
  answers.ask(q, { workItem: item })
  answers.closedCall("run-1", CALL, "timed_out")
  expect(store.getQuestion(q.id)!.status).toBe("stale")
  expect(store.getWorkItem(item.id)!.status).toBe("cancelled")
  expect(lines).toEqual([])
})

test("a store error after the answer does not cancel the work item", () => {
  const { store, sid, answers } = setup()
  const { item, q } = managerQuestion(sid)
  answers.ask(q, { workItem: item })
  store.answerQuestion(q.id, "pg", "text", { person: "ngocbh" })
  expect(store.getWorkItem(item.id)!.status).toBe("done")
  const setQuestionStatus = store.setQuestionStatus.bind(store)
  store.setQuestionStatus = () => {
    throw new StoreError("disk full")
  }
  try {
    expect(() => answers.ask(managerQuestion(sid).q)).toThrow(StoreError)
  } finally {
    store.setQuestionStatus = setQuestionStatus
  }
  expect(store.getWorkItem(item.id)!.status).toBe("done")
})

test("a work item that cannot be cancelled is logged by its error name", () => {
  const { store, sid, answers, lines } = setup()
  const { item, q } = managerQuestion(sid)
  answers.ask(q, { workItem: item })
  const updateWorkItem = store.updateWorkItem.bind(store)
  store.updateWorkItem = () => {
    throw new StoreError("secret /path")
  }
  try {
    store.setQuestionStatus(q.id, "stale")
  } finally {
    store.updateWorkItem = updateWorkItem
  }
  expect(lines).toEqual([`could not settle the work item of question ${q.id}: StoreError`])
  expect(lines.some((line) => line.includes("secret"))).toBe(false)
  expect(store.getWorkItem(item.id)!.status).toBe("open")
})

test("a repeated question id is refused", () => {
  const { store, sid, answers } = setup()
  const q = question(sid, { call_id: CALL })
  answers.ask(q)
  const again = question(sid, { id: q.id, question: "Which cache?", call_id: "run-1/reply/2/0" })
  expect(() => answers.ask(again)).toThrow(DuplicateKey)
  expect(store.listQuestions({ sessionId: sid }).map((s) => [s.question, s.call_id])).toEqual([["Which db?", CALL]])
})

test("carried returns the expired questions discussion or nothing", () => {
  const { store, sid, answers } = setup()
  const earlier = store.addQuestion(question(sid, { discussion: [{ role: "user", author: "kai", text: "before" }] }))
  store.setQuestionStatus(earlier.id, "stale")
  expect(answers.carried(question(sid, { carried_from: earlier.id }))).toEqual([
    { role: "user", author: "kai", text: "before" },
  ])
  expect(answers.carried(question(sid, { carried_from: newId() }))).toEqual([])
  expect(answers.carried(question(sid))).toEqual([])
})

test("a handler called twice with one call id stores one question", async () => {
  const { store, sid, answers } = setup()
  const ask = makeAskUser(store.getSession(sid)!, "run-1", (q, o) => answers.ask(q, o), TO)
  expect(isPending(await ask(askNodeCall(), NODE_CALL))).toBe(true)
  expect(isPending(await ask(askNodeCall(), NODE_CALL))).toBe(true)
  expect(store.listQuestions({ sessionId: sid }).map((q) => q.call_id)).toEqual([NODE_CALL])
})

test("a call id from another run is refused", () => {
  const { store, sid, answers } = setup()
  for (const callId of ["run-2/reply/1/0", "run-1", null]) {
    expect(() => answers.ask(question(sid, { call_id: callId }))).toThrow(TypeError)
  }
  expect(store.listQuestions({ sessionId: sid })).toEqual([])
  const other = store.addQuestion(question(sid, { run_id: "run-2", call_id: "run-1/reply/9/0" }))
  expect(() => answers.ask(question(sid, { call_id: "run-1/reply/9/0" }))).toThrow(TypeError)
  expect(store.listQuestions({ sessionId: sid })).toEqual([other])
})

test.each(["interrupted", "timed_out", "cancelled", "crashed", "failed"])(
  "a closed call answers interrupted or goes stale [%s]",
  (reason) => {
    const { store, sid, answers } = setup()
    const q = answers.ask(question(sid, { call_id: CALL }))
    const got = answers.closedCall("run-1", CALL, reason)!
    expect(got.id).toBe(q.id)
    const stored = store.getQuestion(q.id)!
    if (reason === "interrupted") {
      expect([stored.answer, stored.answer_kind, stored.answered_by, stored.status]).toEqual([
        INTERRUPTED,
        "interrupted",
        null,
        "consumed",
      ])
    } else {
      expect([stored.status, stored.answer_kind]).toEqual(["stale", null])
    }
    expect(got).toEqual(stored)
  },
)

test("a closed call on a flow question goes stale", () => {
  const { store, sid, answers } = setup()
  const q = answers.ask(question(sid, { source: "ask", node_id: "sop#0/ask", call_id: NODE_CALL }))
  answers.closedCall("run-1", NODE_CALL, "interrupted")
  expect([store.getQuestion(q.id)!.status, store.getQuestion(q.id)!.answer_kind]).toEqual(["stale", null])
})

/** An approval card of session `sid` holding call `CALL`. */
function approvalCard(sid: string) {
  return question(sid, {
    source: "approval",
    call_id: CALL,
    question: "rm -rf build",
    options: ["Yes"],
    approval: { kind: "command", tool: "terminal_run", action: "rm -rf build", reason: "Ask mode" },
  })
}

test("an interrupted approval call answers its card interrupted, as a model question's is", () => {
  const { store, sid, answers } = setup()
  const q = answers.ask(approvalCard(sid))
  const got = answers.closedCall("run-1", CALL, "interrupted")!
  const stored = store.getQuestion(q.id)!
  expect([stored.answer, stored.answer_kind, stored.answered_by, stored.status]).toEqual([
    INTERRUPTED,
    "interrupted",
    null,
    "consumed",
  ])
  expect(got).toEqual(stored)
})

test("a crashed approval call makes its card stale", () => {
  const { store, sid, answers } = setup()
  const q = answers.ask(approvalCard(sid))
  answers.closedCall("run-1", CALL, "crashed")
  expect([store.getQuestion(q.id)!.status, store.getQuestion(q.id)!.answer_kind]).toEqual(["stale", null])
})

test("a closed call interrupts a question to the manager and closes its item", () => {
  const { store, sid, answers, lines } = setup()
  const { item, q } = managerQuestion(sid)
  answers.ask(q, { workItem: item })
  answers.closedCall("run-1", CALL, "interrupted")
  const stored = store.getQuestion(q.id)!
  expect([stored.status, stored.answer, stored.answer_kind, stored.answered_by]).toEqual([
    "consumed",
    INTERRUPTED,
    "interrupted",
    null,
  ])
  const closed = store.getWorkItem(item.id)!
  expect([closed.status, closed.resolved_by]).toEqual(["done", null])
  expect(lines).toEqual([])
})

test("an answered question leaves its session's own work item open: only the manager's item is its to settle", () => {
  const { store, answers } = setup()
  const own = store.createWorkItem(workItem())
  const sid = store.createSession(session({ work_item_id: own.id })).id
  const q = answers.ask(question(sid, { work_item_id: own.id, call_id: CALL }))
  store.answerQuestion(q.id, "pg", "text", { person: "ngoc" })
  store.setQuestionStatus(q.id, "consumed")
  expect(store.getWorkItem(own.id)!.status).toBe("open")
  const { item, q: asked } = managerQuestion(sid, "run-1/reply/2/0")
  answers.ask(asked, { workItem: item })
  store.answerQuestion(asked.id, "pg", "text", { person: "ngocbh" })
  expect([store.getWorkItem(item.id)!.status, store.getWorkItem(own.id)!.status]).toEqual(["done", "open"])
})

test("a closed call of another run or an answered question changes nothing", () => {
  const { store, sid, answers } = setup()
  const open = answers.ask(question(sid, { call_id: CALL }))
  const other = store.addQuestion(question(sid, { run_id: "run-2", call_id: "run-2/reply/1/0" }))
  expect(answers.closedCall("run-2", CALL, "cancelled")).toBeUndefined()
  expect(answers.closedCall("run-1", "run-2/reply/1/0", "cancelled")).toBeUndefined()
  const misnamed = store.addQuestion(question(sid, { run_id: "run-2", call_id: "run-1/reply/9/0" }))
  expect(answers.closedCall("run-1", "run-1/reply/9/0", "cancelled")).toBeUndefined()
  expect(store.getQuestion(open.id)!.status).toBe("open")
  expect(store.getQuestion(other.id)!.status).toBe("open")
  expect(store.getQuestion(misnamed.id)!.status).toBe("open")
  store.answerQuestion(open.id, "pg", "text", "office")
  expect(answers.closedCall("run-1", CALL, "interrupted")!.status).toBe("answered")
  expect([store.getQuestion(open.id)!.status, store.getQuestion(open.id)!.answer]).toEqual(["answered", "pg"])
})

/** An open host call of run-1 as `pendingCalls` lists it. */
function pendingCall(over: Partial<PendingCall>): PendingCall {
  return {
    callId: CALL,
    node: "reply",
    tool: ASK_QUESTION_CALL,
    arguments: null,
    pendingSeq: 1,
    deadline: null,
    ask: null,
    held: false,
    source: null,
    target: null,
    ...over,
  }
}

test("reconcile marks an unlisted question stale and stores an unstored call", async () => {
  const { store, sid, answers, lines } = setup()
  const s = store.getSession(sid)!
  const unlisted = answers.ask(question(sid, { call_id: "run-1/reply/1/0" }))
  const kept = answers.ask(question(sid, { call_id: "run-1/reply/4/0" }))
  const other = store.addQuestion(question(sid, { run_id: "run-2", call_id: "run-2/reply/1/0" }))
  const answered = answers.ask(question(sid, { call_id: "run-1/reply/5/0" }))
  store.answerQuestion(answered.id, "pg", "text", "office")
  const calls = [
    pendingCall({ callId: "run-1/reply/2/0", arguments: { question: "Which city?", options: ["Paris", "Rome"] } }),
    pendingCall({ callId: "run-1/reply/4/0", arguments: { question: "Which db?" } }),
    pendingCall({ callId: "run-1/reply/6/0", arguments: { question: "Deploy now?", to: "manager" } }),
    // A model's ask_user is no question here: nothing is stored for it.
    pendingCall({ callId: "run-1/reply/7/0", tool: "ask_user", arguments: { question: "Old?" } }),
  ]
  const askUser = makeAskUser(s, "run-1", (q, o) => answers.ask(q, o), TO)
  const tools = companyTools(store, loadRepo(company()), s, "run-1", (q, o) => answers.ask(q, o))
  const askQuestion = (args: Record<string, unknown>, callId: string) => tools.ask_question!.call(args, { callId })
  await answers.reconcile("run-1", calls, { askUser, askQuestion })
  expect(store.getQuestion(unlisted.id)!.status).toBe("stale")
  expect(store.getQuestion(kept.id)).toEqual(kept)
  expect(store.getQuestion(other.id)!.status).toBe("open")
  expect([store.getQuestion(answered.id)!.status, store.getQuestion(answered.id)!.answer]).toEqual(["answered", "pg"])
  const stored = store.listQuestions({ runId: "run-1", status: "open" })
  // Each addressee comes from the call's `to` and the pinned company: the session's approver, its CEO, or the manager.
  expect(stored.map((q) => [q.call_id, q.source, q.question, q.options, q.addressee, q.asked_to])).toEqual([
    ["run-1/reply/4/0", "ask_question", "Which db?", [], "ngoc", null],
    ["run-1/reply/2/0", "ask_question", "Which city?", ["Paris", "Rome"], "ngocbh", null],
    ["run-1/reply/6/0", "ask_question", "Deploy now?", [], "ngocbh", "manager"],
  ])
  const item = store.getWorkItem(stored[2]!.work_item_id!)!
  expect([item.status, item.assignee, item.kind]).toEqual(["open", "ngocbh", "question"])
  expect(store.listQuestions({ sessionId: sid })).toHaveLength(6)
  expect(lines).toEqual([])
})

test("reconcile logs a recorded blank model question and stores nothing", async () => {
  const { store, sid, answers, lines } = setup()
  const s = store.getSession(sid)!
  const tools = companyTools(store, loadRepo(company()), s, "run-1", (q, o) => answers.ask(q, o))
  const askQuestion = (args: Record<string, unknown>, callId: string) => tools.ask_question!.call(args, { callId })
  const askUser = makeAskUser(s, "run-1", (q, o) => answers.ask(q, o), TO)
  await answers.reconcile("run-1", [pendingCall({ arguments: { question: " " } })], { askUser, askQuestion })
  expect(lines).toEqual([`could not store the question of call ${CALL}: RangeError`])
  expect(store.listQuestions({ sessionId: sid })).toEqual([])
})

test("reconcile rebuilds an ask node call from its recorded inputs", async () => {
  const fake = await fakeLlm()
  const job = makeJob(base(), "flows/turn.yaml", { inputs: {} })
  const handlers = new Pending()
  const worker = await inProcessWorker(job, handlers, { env: fake.env() })
  expect(await worker.wait()).toBe(EXIT_OK)
  expect(handlers.outcome?.status, String(handlers.outcome?.message)).toBe("waiting")
  const calls = pendingCalls(job.log)
  expect(calls.map((call) => [call.node, call.tool, call.callId])).toEqual([["asked", "ask", `${job.run_id}/asked`]])

  const { store, sid, answers, lines } = setup()
  const askUser = makeAskUser(store.getSession(sid)!, job.run_id, (q, o) => answers.ask(q, o), TO)
  await answers.reconcile(job.run_id, calls, { askUser })
  const stored = store.listQuestions({ sessionId: sid })
  expect(stored.map((q) => [q.source, q.node_id, q.question, q.call_id, q.status, q.title, q.answer_schema])).toEqual([
    ["ask", "asked", "Where to?", `${job.run_id}/asked`, "open", null, []],
  ])

  const byHand = pendingCall({
    callId: "run-1/sop#0/ask",
    node: "sop#0/ask",
    tool: "ask",
    arguments: { prompt: "Setup", questions: [{ question: "Why?", header: "Why" }] },
  })
  const askRun1 = makeAskUser(store.getSession(sid)!, "run-1", (q, o) => answers.ask(q, o), TO)
  await answers.reconcile("run-1", [byHand], { askUser: askRun1 })
  const page = store.getQuestionByCall("run-1/sop#0/ask")!
  expect([page.source, page.node_id, page.question]).toEqual(["ask", "sop#0/ask", "Setup"])
  expect(page.questions).toEqual([{ question: "Why?", header: "Why", options: [], multi_select: false, secret: false }])
  expect(lines).toEqual([])
})

test("reconcile rebuilds an ask node's question as its handler got it: title, pages and answer schema", async () => {
  const b = base()
  writeFiles(b.pin, {
    "flows/pick.yaml":
      "id: pick\nname: pick\nnodes:\n  pick:\n    kind: call\n    call: ask\n    node_name: Pick a plan\n" +
      "    input:\n      questions:\n        - question: Which plan?\n          header: plan\n" +
      "          options: [{label: basic}, {label: pro, description: more seats}]\n" +
      "        - question: Why?\n          header: why\n    output: {plan: !str, why: !str}\noutput: ${pick.output}\n",
  })
  const handlers = new Pending()
  const job = makeJob(b, "flows/pick.yaml", { inputs: {} }, handlers)
  const worker = await inProcessWorker(job, handlers)
  expect(await worker.wait()).toBe(EXIT_OK)
  expect(handlers.outcome?.status, String(handlers.outcome?.message)).toBe("waiting")
  const shown = (q: QuestionRecord) => [q.source, q.node_id, q.call_id, q.title, q.question, q.questions, q.answer_schema]

  // The card the live call showed, and the one a restarted office rebuilds from the log alone.
  const live = setup()
  await makeAskUser(live.store.getSession(live.sid)!, job.run_id, (q, o) => live.answers.ask(q, o), TO)(
    handlers.asked[0]!,
    `${job.run_id}/pick`,
  )
  const [asked] = live.store.listQuestions({ sessionId: live.sid })
  expect([asked!.title, asked!.answer_schema.map((field) => field.name), asked!.questions?.length]).toEqual([
    "Pick a plan",
    ["plan", "why"],
    2,
  ])
  const { store, sid, answers, lines } = setup()
  const askUser = makeAskUser(store.getSession(sid)!, job.run_id, (q, o) => answers.ask(q, o), TO)
  await answers.reconcile(job.run_id, pendingCalls(job.log), { askUser })
  expect(store.listQuestions({ sessionId: sid }).map(shown)).toEqual([shown(asked!)])
  expect(lines).toEqual([])
})

// The company group grants it as `company_ask_question`; the no-office host grants it by its own name.
test.each([
  ["company", "company_ask_question"],
  ["ask_question", "ask_question"],
])("reconcile rebuilds an ask_question call as yian records it [tools: %s]", async (grant, shown) => {
  const fake = await fakeLlm()
  fake.script({ tool_calls: [{ name: shown, arguments: { question: "Deploy now?", to: "manager" } }] })
  const b = base()
  writeFiles(b.pin, { "flows/managed.yaml": agentFlow("managed", { node: `    tools: [${grant}]\n` }) })
  const properties = { question: { type: "string" }, to: { type: "string" } }
  const parked = { description: "Ask.", parameters: { type: "object", properties, required: ["question"] }, call: () => pending() }
  const group: Record<string, Record<string, typeof parked>> = { [grant]: { ask_question: parked } }
  const handlers = new Pending({ tools: group })
  const job = makeJob(b, "flows/managed.yaml", {}, handlers)
  const worker = await inProcessWorker(job, handlers, { env: fake.env() })
  expect(await worker.wait()).toBe(EXIT_OK)
  expect(handlers.outcome?.status, String(handlers.outcome?.message)).toBe("waiting")
  // The session actor tells a model question's wait by its tool, from the result and from the log.
  expect(waitsOf(handlers).map((wait) => isAskQuestionCall(String(wait.tool)))).toEqual([true])
  expect(inspectRun(job.log).waits.map((wait) => isAskQuestionCall(wait.tool))).toEqual([true])
  const calls = pendingCalls(job.log)

  const { store, sid, answers, lines } = setup()
  const s = store.getSession(sid)!
  const tools = companyTools(store, loadRepo(company()), s, job.run_id, (q, o) => answers.ask(q, o))
  await answers.reconcile(job.run_id, calls, {
    askUser: makeAskUser(s, job.run_id, (q, o) => answers.ask(q, o), TO),
    askQuestion: (args, callId) => tools.ask_question!.call(args, { callId }),
  })
  const stored = store.listQuestions({ sessionId: sid })
  expect(stored.map((q) => [q.source, q.question, q.call_id, q.status, q.addressee])).toEqual([
    ["ask_question", "Deploy now?", calls[0]!.callId, "open", "ngocbh"],
  ])
  expect(lines).toEqual([])
})

test("reconcile skips calls of another run and logs a call it cannot store by its error name", async () => {
  const { store, sid, answers, lines } = setup()
  const s = store.getSession(sid)!
  const tools = companyTools(store, loadRepo(company()), s, "run-1", (q, o) => answers.ask(q, o))
  const seen: string[] = []
  const askQuestion = (args: Record<string, unknown>, callId: string) => {
    seen.push(callId)
    if (callId === "run-1/reply/3/0") return Promise.reject(new StoreError("secret"))
    return tools.ask_question!.call(args, { callId })
  }
  const asked: string[] = []
  const calls = [
    pendingCall({ callId: "run-2/reply/1/0", arguments: { question: "Elsewhere?" } }),
    pendingCall({ callId: "run-1/reply/2/0", tool: "shout", arguments: { text: "hi" } }),
    pendingCall({ callId: "run-1/reply/3/0", arguments: { question: "secret question" } }),
    pendingCall({ callId: "run-1/reply/4/0", arguments: { question: "Which city?" } }),
  ]
  await answers.reconcile("run-1", calls, {
    askUser: (_request, callId) => asked.push(callId),
    askQuestion,
  })
  expect(seen).toEqual(["run-1/reply/3/0", "run-1/reply/4/0"])
  expect(asked).toEqual([])
  expect(lines).toEqual(["could not store the question of call run-1/reply/3/0: StoreError"])
  expect(lines.some((line) => line.includes("secret"))).toBe(false)
  expect(store.listQuestions({ sessionId: sid }).map((q) => [q.call_id, q.question])).toEqual([
    ["run-1/reply/4/0", "Which city?"],
  ])
})
