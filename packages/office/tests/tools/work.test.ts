/** Company tools bound to the caller: ask_question, create_work_item, comment. */
import { isPending, ToolSet } from "@ngocbh/yian/tools"
import { expect, test } from "bun:test"
import { loadRepo } from "../../src/company/loader.ts"
import { Answers, type OnQuestion } from "../../src/runtime/questions/ask.ts"
import { NotFound, type QuestionRecord, type SessionRecord, type Store } from "../../src/runtime/store/store.ts"
import { type AskHost, companyTools, tools as workTools } from "../../src/tools/work.ts"
import { groupSpecs, toolSpec } from "../../src/runtime/worker/job.ts"
import { answerRequest, BaseHandlers, modelFromSchema, remoteTool } from "../../src/runtime/worker/rpc.ts"
import { officeEnd, workerFor } from "../runtime/worker/helpers.ts"
import { person } from "../company/helpers.ts"
import { company, makeCompany, openStore, question, session, workItem } from "./helpers.ts"

/** The yian call of an `ask_question` call in the tools' run. */
const CALL = { callId: "run-1/reply/1/0" }

/** An `onQuestion` that stores through an `Answers` on `store` and records each question it is handed. */
class Desk {
  readonly asked: QuestionRecord[] = []
  readonly answers: Answers

  constructor(store: Store) {
    this.answers = new Answers(store)
  }

  readonly onQuestion: OnQuestion = (q, options) => {
    this.asked.push(q)
    return this.answers.ask(q, options)
  }
}

function setup() {
  const store = openStore()
  const repo = loadRepo(company())
  const item = store.createWorkItem(workItem({ requester: "minh" }))
  const s = store.createSession(session({ person: "minh", work_item_id: item.id }))
  const desk = new Desk(store)
  const tools = companyTools(store, repo, s, "run-1", desk.onQuestion)
  return { store, repo, s, item, desk, tools }
}

/** The company tools for `s`, with `desk` storing their questions. */
function toolsFor(store: Store, s: SessionRecord, desk: Desk) {
  return companyTools(store, loadRepo(company()), s, "run-1", desk.onQuestion)
}

test("the group has three tools and no ask user", async () => {
  const { tools } = setup()
  expect(new Set(Object.keys(tools))).toEqual(new Set(["ask_question", "create_work_item", "comment"]))
  const [spec] = groupSpecs({ company: tools }).company!.filter((s) => s.name === "ask_question")
  expect(spec!.parameters.required).toEqual(["question"])
  expect(Object.keys(spec!.parameters.properties as object)).toEqual(["question", "to", "options"])
  expect(spec!.resumable).toBe(true)
  const rpc = await officeEnd(new BaseHandlers({ tools: { company: tools } }))
  const set = new ToolSet({
    company: Object.entries(tools).map(([name, tool]) => remoteTool(rpc, "company", toolSpec(name, tool))),
  })
  expect(set.groups).toEqual(["company"])
})

test("asking the manager opens their work item and returns the formatted answer", async () => {
  const { store, s, item: parent, desk, tools } = setup()
  const options = ["Retry", "Back off", "Stop minh"]
  const ask = () => tools.ask_question!.call({ question: "Retry or back off?", to: "manager", options }, CALL)
  expect(isPending(await ask())).toBe(true)
  expect(desk.asked).toHaveLength(1)
  const q = desk.asked[0]!
  expect([q.source, q.asker, q.addressee, q.node_id, q.session_id, q.run_id, q.call_id]).toEqual([
    "ask_question",
    "minh",
    "ngocbh",
    null,
    s.id,
    "run-1",
    CALL.callId,
  ])
  expect(q.options).toEqual(["Retry", "Back off"])
  const item = store.getWorkItem(q.work_item_id!)!
  expect([item.kind, item.requester, item.assignee, item.parent_id, item.title, item.status]).toEqual([
    "question",
    "minh",
    "ngocbh",
    parent.id,
    "Retry or back off?",
    "open",
  ])
  store.answerQuestion(q.id, "Back off", "option", { person: "ngocbh" })
  const done = store.getWorkItem(item.id)!
  expect([done.status, done.resolved_by]).toEqual(["done", "ngocbh"])
  expect(await ask()).toBe('@ngocbh chose "Back off" (option 2 of the 2 shown).')
})

test("ask_question options accept any shape", async () => {
  const { desk, tools } = setup()
  const spec = groupSpecs({ company: tools }).company!.find((s) => s.name === "ask_question")!
  const args = modelFromSchema("ask_question_args", spec.parameters).parse({ question: "q?", options: { bad: 1 } })
  await tools.ask_question!.call(args, CALL)
  expect(desk.asked[0]!.options).toEqual([])
})

const KINDS = ["sent_back", "interrupted"] as const

test.each(KINDS)("a question to the manager closes their work item on any answer [%s]", async (kind) => {
  const store = openStore()
  const s = store.createSession(session({ person: "minh" }))
  const desk = new Desk(store)
  await toolsFor(store, s, desk).ask_question!.call({ question: "Deploy now?", to: "manager" }, CALL)
  store.answerQuestion(desk.asked[0]!.id, null, kind, { person: "ngocbh" })
  expect(store.getWorkItem(desk.asked[0]!.work_item_id!)!.status).toBe("done")
})

test("a question to the manager leaves no work item when it cannot be stored", async () => {
  const store = openStore()
  const unstored = session({ person: "minh" })
  const call = toolsFor(store, unstored, new Desk(store)).ask_question!.call({ question: "Deploy now?", to: "manager" }, CALL)
  await expect(call).rejects.toThrow(NotFound)
  expect(store.listWorkItems()).toEqual([])
})

test("a question to the manager cancels their work item when it expires", async () => {
  const store = openStore()
  const s = store.createSession(session({ person: "minh" }))
  const desk = new Desk(store)
  await toolsFor(store, s, desk).ask_question!.call({ question: "Deploy now?", to: "manager" }, CALL)
  // As a card's `ended` does.
  store.setQuestionStatus(desk.asked[0]!.id, "stale")
  expect(store.getWorkItem(desk.asked[0]!.work_item_id!)!.status).toBe("cancelled")
})

test("asking the manager with no manager is an error", async () => {
  const store = openStore()
  const s = store.createSession(session({ person: "ngocbh" }))
  const call = toolsFor(store, s, new Desk(store)).ask_question!.call({ question: "anyone?", to: "manager" }, CALL)
  await expect(call).rejects.toThrow(RangeError)
  await expect(call).rejects.toThrow("no manager")
})

test("ask_question with no `to` asks the thread's person, with its own work item as context and none filed", async () => {
  const store = openStore()
  const own = store.createWorkItem(workItem({ requester: "minh" }))
  const desk = new Desk(store)
  const opened = store.createSession(session({ person: "minh", work_item_id: own.id, opened_by: "kai" }))
  // Anyone the session names as its opener: the office checked who may open it.
  expect(isPending(await toolsFor(store, opened, desk).ask_question!.call({ question: "Which db?" }, CALL))).toBe(true)
  // Opened by nobody: its approver is the CEO at the pinned commit.
  const unopened = store.createSession(session({ person: "minh" }))
  const call = { callId: "run-1/reply/2/0" }
  expect(isPending(await toolsFor(store, unopened, desk).ask_question!.call({ question: "Which db?", to: "" }, call)))
    .toBe(true)
  expect(desk.asked.map((q) => [q.source, q.addressee, q.addressee_session, q.work_item_id, q.asked_to])).toEqual([
    ["ask_question", "kai", null, own.id, null],
    ["ask_question", "ngocbh", null, null, null],
  ])
  expect(store.listWorkItems().map((i) => i.id)).toEqual([own.id])
  store.answerQuestion(desk.asked[0]!.id, "pg", "text", { person: "kai" })
  expect(store.getWorkItem(own.id)!.status).toBe("open")
})

test("ask_question to a person asks them; an unknown handle, oneself, a starter or any other `to` is refused", async () => {
  const store = openStore()
  const desk = new Desk(store)
  const s = store.createSession(session({ person: "minh", opened_by: "ngocbh" }))
  const repo = makeCompany({
    "people/kai/person.yaml": { handle: "kai", name: "Kai", kind: "human", title: "Designer", manager: "ngocbh" },
  })
  const tools = companyTools(store, loadRepo(repo), s, "run-1", desk.onQuestion)
  expect(isPending(await tools.ask_question!.call({ question: "Blue?", to: "@kai" }, CALL))).toBe(true)
  expect(desk.asked.map((q) => [q.addressee, q.work_item_id, q.asked_to])).toEqual([["kai", null, "@kai"]])
  const refusals: [unknown, string][] = [
    ["@nobody", "no person '@nobody'"],
    ["@minh", "you can't ask yourself"],
    ["starter", "this thread has no starter"],
    ["kai", '`to` must be "manager" or a person\'s "@handle"'],
    [7, '`to` must be "manager" or a person\'s "@handle"'],
  ]
  for (const [to, message] of refusals) {
    const call = tools.ask_question!.call({ question: "Blue?", to }, { callId: "run-1/reply/9/0" })
    await expect(call).rejects.toThrow(RangeError)
    await expect(call).rejects.toThrow(message)
  }
  expect(store.listQuestions({ sessionId: s.id })).toHaveLength(1)
  expect(store.listWorkItems()).toEqual([])
})

/** A company where lead, an employee, manages minh, and kai is an employee who manages no one. */
function employees(): string {
  const agent = { kind: "agent", manager: "ngocbh", main: "../../shared/flows/chat.yaml" }
  return makeCompany({
    "people/lead/person.yaml": { handle: "lead", name: "Lead", title: "Lead", ...agent },
    "people/kai/person.yaml": { handle: "kai", name: "Kai", title: "Engineer", ...agent },
    "people/minh/person.yaml": person("minh", { manager: "lead" }),
  })
}

/** An `AskHost` that makes each ask thread as the office would store it (queued, of kind `ask`, naming its question)
 *  and records the questions it made one for and the threads it admitted. */
class Threads implements AskHost {
  readonly made: QuestionRecord[] = []
  readonly admitted: string[] = []

  async thread(question: QuestionRecord): Promise<SessionRecord> {
    this.made.push(question)
    return session({ person: question.addressee, kind: "ask", status: "queued", question_id: question.id })
  }

  admit(threadId: string): void {
    this.admitted.push(threadId)
  }
}

test.each([
  ["manager", "lead", true],
  ["@kai", "kai", false],
])("asking an employee [%s] stores the question with the ask thread that answers it, in one transaction, then admits it", async (to, who, filed) => {
  const store = openStore()
  const desk = new Desk(store)
  const asks = new Threads()
  const s = store.createSession(session({ person: "minh", opened_by: "ngocbh" }))
  const tools = companyTools(store, loadRepo(employees()), s, "run-1", desk.onQuestion, { asks })
  expect(isPending(await tools.ask_question!.call({ question: "Ship it?", to }, CALL))).toBe(true)
  const q = store.getQuestionByCall(CALL.callId)!
  const thread = store.askThreadOf(q.id)!
  expect([q.addressee, q.addressee_session, q.asked_to]).toEqual([who, thread.id, to])
  expect([thread.kind, thread.person, thread.status]).toEqual(["ask", who, "queued"])
  expect(asks.admitted).toEqual([thread.id])
  // The manager's work item is filed as for any manager.
  const items = store.listWorkItems()
  if (filed) {
    expect(items.map((i) => [i.id, i.assignee, i.kind, i.requester])).toEqual([[q.work_item_id, "lead", "question", "minh"]])
  } else {
    expect(items).toEqual([])
  }
  // One question per call id: the call again makes no second thread and admits nothing.
  expect(isPending(await tools.ask_question!.call({ question: "Ship it?", to }, CALL))).toBe(true)
  expect([asks.made.length, asks.admitted.length, store.listQuestions().length]).toEqual([1, 1, 1])
  expect(store.listSessions({ kind: "ask" }).map((t) => t.id)).toEqual([thread.id])
  // Answered by its thread, the same call gets the answer, signed by the employee.
  store.answerQuestion(q.id, "Yes, after the tests pass.", "text", { session: thread.id })
  expect(await tools.ask_question!.call({ question: "Ship it?", to }, CALL)).toBe(`@${who} answered: Yes, after the tests pass.`)
})

test("an employee is asked only where ask threads run: with none bound, the question is refused and nothing is stored", async () => {
  const store = openStore()
  const s = store.createSession(session({ person: "minh", opened_by: "ngocbh" }))
  const tools = companyTools(store, loadRepo(employees()), s, "run-1", new Desk(store).onQuestion)
  for (const to of ["manager", "@kai"]) {
    const call = tools.ask_question!.call({ question: "Ship it?", to }, CALL)
    await expect(call).rejects.toThrow(RangeError)
    await expect(call).rejects.toThrow("can't be asked from here")
  }
  expect([store.listQuestions(), store.listWorkItems(), store.listSessions({ kind: "ask" })]).toEqual([[], [], []])
})

test("an ask thread that can't be made refuses the call, and nothing is stored", async () => {
  const store = openStore()
  const s = store.createSession(session({ person: "minh", opened_by: "ngocbh" }))
  const asks: AskHost = { thread: () => Promise.reject(new Error("nobody answers")), admit: () => {} }
  const tools = companyTools(store, loadRepo(employees()), s, "run-1", new Desk(store).onQuestion, { asks })
  await expect(tools.ask_question!.call({ question: "Ship it?", to: "manager" }, CALL)).rejects.toThrow("nobody answers")
  expect([store.listQuestions(), store.listWorkItems(), store.listSessions({ kind: "ask" })]).toEqual([[], [], []])
})

test("an ask thread that doesn't name its question is never stored", () => {
  const store = openStore()
  const s = store.createSession(session({ person: "minh" }))
  const answers = new Answers(store)
  const q = question(s.id, { call_id: "run-1/reply/1/0", addressee: "kai" })
  const thread = session({ person: "kai", kind: "ask", status: "queued", question_id: q.id })
  // The question names no addressee session, so the two don't name each other.
  expect(() => answers.ask(q, { thread })).toThrow(TypeError)
  expect(() => answers.ask({ ...q, addressee_session: thread.id }, { thread: { ...thread, kind: "side" } })).toThrow(
    TypeError,
  )
  expect([store.listQuestions(), store.listSessions({ kind: "ask" })]).toEqual([[], []])
})

test("create work item and comment", async () => {
  const { store, item: parent, tools } = setup()
  const out = String(
    await tools.create_work_item!.call({
      title: "Fix the flaky test",
      summary: "retry() flakes",
      assignee: "minh",
    }),
  )
  const itemId = out.replace(/^created work item /, "")
  const item = store.getWorkItem(itemId)!
  expect([item.kind, item.status, item.requester, item.assignee, item.parent_id, item.summary]).toEqual([
    "task",
    "open",
    "minh",
    "minh",
    parent.id,
    "retry() flakes",
  ])
  expect(await tools.comment!.call({ work_item_id: itemId, body: "on it" })).toBe(`commented on ${itemId}`)
  const comments = store.listComments(itemId)
  expect(comments.map((c) => [c.author, c.body])).toEqual([["minh", "on it"]])
})

test("bad arguments are errors for the model", () => {
  const { tools } = setup()
  expect(() => tools.create_work_item!.call({ title: "x", assignee: "ghost" })).toThrow(RangeError)
  expect(() => tools.create_work_item!.call({ title: "x", assignee: "ghost" })).toThrow("no person 'ghost'")
  expect(() => tools.comment!.call({ work_item_id: "01J9ZZZZZZZZZZZZZZZZZZZZZZ", body: "hi" })).toThrow(RangeError)
  expect(() => tools.comment!.call({ work_item_id: "01J9ZZZZZZZZZZZZZZZZZZZZZZ", body: "hi" })).toThrow("no work item")
})

/** The error `fn` throws; fails the test if it returns. */
function thrown(fn: () => unknown): Error {
  try {
    fn()
  } catch (error) {
    return error as Error
  }
  throw new Error("expected a throw")
}

test("a comment on a hidden work item is no work item and stores nothing", () => {
  const { store, tools } = setup()
  const hidden = store.createWorkItem(workItem({ requester: "ngocbh", assignee: null }))
  const error = thrown(() => tools.comment!.call({ work_item_id: hidden.id, body: "x" }))
  expect(error).toBeInstanceOf(RangeError)
  expect(error.message).toBe(`no work item '${hidden.id}'`)
  expect(store.listComments(hidden.id)).toEqual([])
})

test("a hidden id answers as an unknown id does", () => {
  const { store, tools } = setup()
  const hidden = store.createWorkItem(workItem({ requester: "ngocbh" }))
  const unknown = "01J9ZZZZZZZZZZZZZZZZZZZZZZ"
  const replies = [hidden.id, unknown].map((id) => {
    const error = thrown(() => tools.comment!.call({ work_item_id: id, body: "x" }))
    return [error.constructor.name, error.message.replace(id, "<id>")]
  })
  expect(replies[0]).toEqual(replies[1]!)
})

test("a hidden id with a bad body is no work item", () => {
  const { store, tools } = setup()
  const hidden = store.createWorkItem(workItem({ requester: "ngocbh" }))
  const error = thrown(() => tools.comment!.call({ work_item_id: hidden.id, body: 4242 }))
  expect(error).toBeInstanceOf(RangeError)
  expect(error.message).toContain("no work item")
})

test("comments reach items visible by requester assignee or child", async () => {
  const { store, item, tools } = setup()
  const items = [
    store.createWorkItem(workItem({ requester: "ngocbh", assignee: "minh" })),
    store.createWorkItem(workItem({ requester: "minh" })),
    store.createWorkItem(workItem({ requester: "ngocbh", parent_id: item.id })),
  ]
  for (const { id } of items) {
    expect(await tools.comment!.call({ work_item_id: id, body: "seen" })).toBe(`commented on ${id}`)
  }
})

test("a session without a work item comments only on its own items", async () => {
  const store = openStore()
  const s = store.createSession(session({ person: "minh", work_item_id: null }))
  const tools = toolsFor(store, s, new Desk(store))
  const own = store.createWorkItem(workItem({ requester: "minh" }))
  const other = store.createWorkItem(workItem({ requester: "ngocbh" }))
  expect(await tools.comment!.call({ work_item_id: own.id, body: "x" })).toBe(`commented on ${own.id}`)
  expect(() => tools.comment!.call({ work_item_id: other.id, body: "x" })).toThrow("no work item")
})

test("a child made after the tools counts", async () => {
  const { store, item, tools } = setup()
  const later = store.createWorkItem(workItem({ requester: "ngocbh", parent_id: item.id }))
  expect(await tools.comment!.call({ work_item_id: later.id, body: "x" })).toBe(`commented on ${later.id}`)
})

test("company tool arguments of the wrong type store nothing", async () => {
  const { store, s, item, tools } = setup()
  const V = 4242424242
  /** Asserts `fn` throws a TypeError naming `field` without quoting `V`. */
  const typeError = (fn: () => unknown, field: string) => {
    let error: unknown
    try {
      fn()
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toContain(field)
    expect((error as Error).message).not.toContain(String(V))
  }
  for (const id of [{}, [item.id]]) {
    expect(() => tools.comment!.call({ work_item_id: id, body: "hi" })).toThrow(RangeError)
    expect(() => tools.comment!.call({ work_item_id: id, body: "hi" })).toThrow("no work item")
  }
  typeError(() => tools.comment!.call({ work_item_id: item.id, body: V }), "body")
  expect(() => tools.create_work_item!.call({ title: "x", assignee: V })).toThrow(RangeError)
  expect(() => tools.create_work_item!.call({ title: "x", assignee: V })).toThrow("no person")
  typeError(() => tools.create_work_item!.call({ title: V }), "title")
  typeError(() => tools.create_work_item!.call({ title: "x", summary: V }), "summary")
  await expect(tools.ask_question!.call({ question: V }, CALL)).rejects.toThrow(RangeError)
  await expect(tools.ask_question!.call({ question: V, to: "manager" }, CALL)).rejects.toThrow("question is blank")
  expect(store.listWorkItems().map((i) => i.id)).toEqual([item.id])
  expect(store.listComments(item.id)).toEqual([])
  expect(store.listQuestions({ sessionId: s.id })).toEqual([])
})

test("a question to the manager titles their work item with the question on one line", async () => {
  const { store, desk, tools } = setup()
  let calls = 0
  const titleOf = async (question: string) => {
    await tools.ask_question!.call({ question, to: "manager" }, { callId: `run-1/reply/${++calls}/0` })
    return store.getWorkItem(desk.asked.at(-1)!.work_item_id!)!.title
  }
  expect(await titleOf("  Retry\n\tor  back off?  ")).toBe("Retry or back off?")
  const long = "a".repeat(40) + "😀" + "b".repeat(59)
  expect([...long]).toHaveLength(100)
  const title = await titleOf(long)
  expect([...title]).toHaveLength(80)
  expect(title).toBe("a".repeat(40) + "😀" + "b".repeat(39))
  // A blank question asks nothing, so it files nothing.
  await expect(titleOf(" \n\t ")).rejects.toThrow("the question is blank")
})

test("ask_question without an on question callback stores nothing", async () => {
  const { store, repo, s, item } = setup()
  const tools = workTools({ store, repo, session: s, runId: "run-1" })
  await expect(tools.ask_question!.call({ question: "Deploy now?", to: "manager" }, CALL)).rejects.toThrow("nobody is here to answer")
  expect(store.listWorkItems().map((i) => i.id)).toEqual([item.id])
  expect(store.listQuestions()).toEqual([])
})

test("ask_question called twice with one call id stores one question and one work item", async () => {
  const { store, s, item, tools } = setup()
  expect(isPending(await tools.ask_question!.call({ question: "Deploy now?", to: "manager" }, CALL))).toBe(true)
  expect(isPending(await tools.ask_question!.call({ question: "Deploy now?", to: "manager" }, CALL))).toBe(true)
  const questions = store.listQuestions({ sessionId: s.id })
  expect(questions.map((q) => q.call_id)).toEqual([CALL.callId])
  expect(store.listWorkItems().map((i) => i.id).sort()).toEqual([item.id, questions[0]!.work_item_id!].sort())
})

test("ask_question without a call id stores nothing", async () => {
  const { store, item, tools } = setup()
  await expect(tools.ask_question!.call({ question: "Deploy now?", to: "manager" })).rejects.toThrow(TypeError)
  await expect(tools.ask_question!.call({ question: "Deploy now?", to: "manager" })).rejects.toThrow("call id")
  expect(store.listQuestions()).toEqual([])
  expect(store.listWorkItems().map((i) => i.id)).toEqual([item.id])
})

test("an office stop leaves the manager's item open", async () => {
  const { store, desk, tools } = setup()
  // Nothing waits on the answer: with no answer and no expiry stored, the item stays as it was stored.
  expect(isPending(await tools.ask_question!.call({ question: "Deploy now?", to: "manager" }, CALL))).toBe(true)
  expect(store.getQuestion(desk.asked[0]!.id)!.status).toBe("open")
  expect(store.getWorkItem(desk.asked[0]!.work_item_id!)!.status).toBe("open")
})

test("ask_question replies pending through the office handlers", async () => {
  const { store, s, tools } = setup()
  const handlers = new BaseHandlers({ tools: { company: tools } })
  const frame = {
    type: "tool_call",
    id: 1,
    group: "company",
    name: "ask_question",
    args: { question: "Deploy now?", to: "manager" },
    call_id: CALL.callId,
  }
  const got = await answerRequest(frame, handlers, workerFor(handlers, { run_id: "run-1" }))
  expect(got).toEqual({ type: "tool_result", id: 1, pending: true })
  expect(store.listQuestions({ sessionId: s.id }).map((q) => q.call_id)).toEqual([CALL.callId])
})
