/** The office's side of an employee's SOP tools (`Sops`, the chat harness's `SopHost`): the SOPs it may start, a start
 *  as its call, and status, message and stop, which reach only the threads started below the calling thread. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test"
import { parse, stringify } from "yaml"
import { Sops } from "../../../src/features/chat/sop_host.ts"
import { alwaysOption, YES } from "../../../src/runtime/questions/approval.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import type { SessionRecord } from "../../../src/runtime/store/store.ts"
import type { SopCaller, ThreadView } from "../../../src/tools/sops.ts"
import { FORGED_SOPS, FORGED_STARTS, git, person, REVIEW_SOP, TASK_SOP } from "../../company/helpers.ts"
import { CEO } from "../../server/helpers.ts"
import { waitFor } from "../../helpers.ts"
import {
  card,
  fakeLlm,
  type HarnessOffice,
  LAN,
  makeHarness,
  noWorkersLeft,
  runLog,
  running,
  status,
  texts,
} from "./helpers.ts"

setDefaultTimeout(90_000)
afterAll(noWorkersLeft)

/** A review under another name, with a description, which a review thread may start. */
const TRIAGE_SOP = REVIEW_SOP.replace("id: review\nname: review", "id: triage\nname: triage\ndescription: Sort a change.")

/** An SOP whose only inbox takes verdicts: it has no message inbox. */
const VERDICT_ONLY = `id: verdict
name: verdict
typedefs:
  Verdict: {approve: bool, note: str}
input:
  verdicts: !Inbox(Verdict)
nodes:
  verdict:
    kind: call
    call: take
    input:
      from: \${input.verdicts}
      take: all
output: \${verdict.output.events}
`

/** minh's SOPs; kai, another employee, who lists review too; and lan, a person, minh's manager. */
const FILES: Record<string, unknown> = {
  ...LAN,
  "people/minh/review.yaml": REVIEW_SOP,
  "people/minh/triage.yaml": TRIAGE_SOP,
  "people/minh/summarize.yaml": TASK_SOP,
  "people/minh/verdict.yaml": VERDICT_ONLY,
  "people/minh/person.yaml": person("minh", {
    manager: "lan",
    sops: ["review", "triage", "summarize", "verdict"].map((name) => ({ flow: `${name}.yaml` })),
  }),
  "people/kai/person.yaml": person("minh", { handle: "kai", name: "Kai", sops: [{ flow: "../minh/review.yaml" }] }),
}

/** An office over `FILES` and `more`, whose chats are granted the `sop` group, over the harness's SOP host. */
async function office(
  fake: Awaited<ReturnType<typeof fakeLlm>>,
  more: Record<string, unknown> = {},
  defaults: Record<string, unknown> = {},
): Promise<HarnessOffice> {
  return makeHarness(fake, { files: { ...FILES, ...more }, defaults })
}

/** A chat of `handle`'s opened by the CEO, at its first turn. */
async function chatOf(h: HarnessOffice, handle = "minh", openedBy = CEO): Promise<SessionRecord> {
  const chat = await h.harness.startSession(handle, h.folder, { openedBy })
  await waitFor(() => status(h, chat.id) === "idle", { what: "the chat at its turn" })
  return h.store.getSession(chat.id)!
}

/** Session `sid` calling, from its newest run. */
function caller(h: HarnessOffice, sid: string): SopCaller {
  return { session: sid, runId: h.store.getSession(sid)!.run_ids.at(-1)! }
}

/** A call id of `sid`'s newest run no other call has. */
let calls = 0
function callOf(h: HarnessOffice, sid: string): string {
  return `${caller(h, sid).runId}/work/1/${100 + calls++}`
}

/** The employee's start of `sop` from session `sid`, as the host's start. */
async function startFrom(h: HarnessOffice, sid: string, sop: string, inputs: Record<string, unknown>): Promise<SessionRecord> {
  const view = await h.harness.sops.start(caller(h, sid), callOf(h, sid), sop, inputs)
  return h.store.getSession(view.thread)!
}

/** The status, code and message of the `HarnessError` `call` rejects with. */
async function refusal(call: Promise<unknown>): Promise<[number, string, string]> {
  try {
    await call
  } catch (error) {
    if (error instanceof HarnessError) return [error.status, error.code, error.message]
    throw error
  }
  throw new Error("expected a refusal")
}

/** What an id of no thread answers. */
const unknown = (id: string): [number, string, string] => [404, "not_found", `no thread ${JSON.stringify(id)} was started from here`]

/** Each keyed send thread `sid`'s run took: its inbox, its key and who made it, as its log holds them. */
function keyedSends(h: HarnessOffice, sid: string): [string, string, Record<string, unknown>][] {
  const SENT = "__start__."
  const log = runLog(h, sid)
  if (!fs.existsSync(log)) return []
  return fs
    .readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line.includes('"kind":"pool_commit"'))
    .map((line) => JSON.parse(line).payload as Record<string, unknown>)
    .filter((payload) => String(payload.key).startsWith(SENT) && typeof payload.send_key === "string")
    .map((payload) => [String(payload.key).slice(SENT.length), payload.send_key as string, payload.by as Record<string, unknown>])
}

test("status, message and stop reach only the threads started below the caller; any other id answers as no thread does", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const chat = await chatOf(h)
  const mine = await startFrom(h, chat.id, "review", { change: "PR 1" })
  const sibling = await startFrom(h, chat.id, "review", { change: "PR 2" })
  const grandchild = await startFrom(h, mine.id, "triage", { change: "PR 3" })
  const nephew = await startFrom(h, sibling.id, "triage", { change: "PR 4" })
  const other = await chatOf(h)
  const cousin = await startFrom(h, other.id, "review", { change: "PR 5" })
  const kai = await chatOf(h, "kai")
  const kais = await startFrom(h, kai.id, "review", { change: "PR 6" })
  const personal = await h.harness.startSop("review", { change: "PR 7" }, { by: "lan", handle: "minh", cwd: h.folder })
  // The chat reaches everything started below it, its grandchildren too.
  const seen = (await h.harness.sops.status(caller(h, chat.id))) as ThreadView[]
  expect(seen.map((view) => view.thread).sort()).toEqual([mine.id, sibling.id, grandchild.id, nephew.id].sort())
  expect(((await h.harness.sops.status(caller(h, chat.id), nephew.id)) as ThreadView).thread).toBe(nephew.id)
  // The first review reaches its own child alone: not a sibling's child, a sibling, its starter, itself, another
  // chat's thread, another employee's, or a thread a person started.
  const from = caller(h, mine.id)
  expect(((await h.harness.sops.status(from)) as ThreadView[]).map((view) => view.thread)).toEqual([grandchild.id])
  const outside = [nephew, sibling, chat, mine, cousin, kai, kais, personal].map((s) => s.id)
  for (const id of [...outside, "01JA1H0000000000000000000Z", "summarize r1", ""]) {
    expect(await refusal(h.harness.sops.status(from, id))).toEqual(unknown(id))
    expect(await refusal(h.harness.sops.message(from, callOf(h, mine.id), id, "stop that"))).toEqual(unknown(id))
    expect(await refusal(h.harness.sops.stop(from, id))).toEqual(unknown(id))
  }
  // Nothing outside was stopped or sent to.
  for (const id of outside) expect(status(h, id)).not.toBe("ended")
  for (const s of [nephew, sibling, cousin, kais, personal]) expect(keyedSends(h, s.id)).toEqual([])
  for (const s of [chat, other, kai, mine, sibling, grandchild, nephew, cousin, kais, personal]) {
    await h.harness.end(s.id).catch(() => {})
  }
})

test("a message goes to the thread's message inbox, signed as the employee with the calling run, and the same call sends it once", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "Reviewed." })
  const h = await office(fake)
  const chat = await chatOf(h)
  const review = await startFrom(h, chat.id, "review", { change: "PR 1" })
  await waitFor(() => status(h, review.id) === "idle" && !running(h.registry, review.id), { what: "the review at rest" })
  const from = caller(h, chat.id)
  const call = callOf(h, chat.id)
  expect(await h.harness.sops.message(from, call, review.id, "Look at the tests first.")).toEqual({
    thread: review.id,
    sent: true,
    as: "turn",
  })
  await waitFor(() => keyedSends(h, review.id).length === 1 && !running(h.registry, review.id), { what: "the message" })
  // The same call again appends nothing.
  await h.harness.sops.message(from, call, review.id, "Look at the tests first.")
  await waitFor(() => !running(h.registry, review.id), { what: "the run at rest" })
  expect(keyedSends(h, review.id)).toEqual([
    ["messages", `sop:${call}`, { kind: "agent", name: "minh", run: from.runId, node: "work" }],
  ])
  await h.harness.sendValue(review.id, "verdicts", { approve: true, note: "fine" }, { by: CEO })
  await waitFor(() => status(h, review.id) === "ended", { what: "the review's end" })
  expect(JSON.stringify(fake.requests()[0])).toContain("Look at the tests first.")
  // An ended thread isn't sent to, and says so.
  expect(await h.harness.sops.message(from, callOf(h, chat.id), review.id, "And the docs.")).toEqual({
    thread: review.id,
    sent: false,
    why: "it has ended: it is ended",
  })
  await h.harness.end(chat.id)
})

test("a message never reaches a typed inbox: a thread with no message inbox refuses it, and a queued thread isn't sent to", async () => {
  const fake = await fakeLlm()
  const h = await office(fake, {}, { max_sop_threads: 1 })
  const chat = await chatOf(h)
  const verdict = await startFrom(h, chat.id, "verdict", {})
  await waitFor(() => !running(h.registry, verdict.id), { what: "the verdict thread at rest" })
  const from = caller(h, chat.id)
  const [code, name] = await refusal(h.harness.sops.message(from, callOf(h, chat.id), verdict.id, '{"approve": true}'))
  expect([code, name]).toEqual([409, "no_inbox"])
  expect(keyedSends(h, verdict.id)).toEqual([])
  // One thread holds the only slot while its run call runs: the next is queued, with no run to read a message.
  const hold = h.hold()
  const busy = startFrom(h, chat.id, "summarize", { task: "Sum up." })
  await hold.entered
  const queued = await startFrom(h, chat.id, "review", { change: "PR 1" })
  expect(status(h, queued.id)).toBe("queued")
  expect(await h.harness.sops.message(from, callOf(h, chat.id), queued.id, "Hello")).toEqual({
    thread: queued.id,
    sent: false,
    why: "it is queued: it waits for a slot to run in, so nothing reads messages yet; send it again once it runs",
  })
  expect(((await h.harness.sops.status(from, queued.id)) as ThreadView).status).toBe("queued")
  hold.release()
  await busy.catch(() => {})
  for (const s of [chat, verdict, queued]) await h.harness.end(s.id).catch(() => {})
})

test("stop ends a thread below the caller, and stopping it again says it had already stopped", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const chat = await chatOf(h)
  const review = await startFrom(h, chat.id, "review", { change: "PR 1" })
  const from = caller(h, chat.id)
  expect(await h.harness.sops.stop(from, review.id)).toEqual({ thread: review.id, stopped: true, why: null })
  expect(status(h, review.id)).toBe("ended")
  expect(await h.harness.sops.stop(from, review.id)).toEqual({
    thread: review.id,
    stopped: false,
    why: "it had already stopped: it is ended",
  })
  await h.harness.end(chat.id)
})

test("status reads a thread's row and its run's log: where its run is, and who it waits on", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const chat = await chatOf(h)
  const review = await startFrom(h, chat.id, "review", { change: "PR 1" })
  await waitFor(() => status(h, review.id) === "idle" && !running(h.registry, review.id), { what: "the review at rest" })
  const view = (await h.harness.sops.status(caller(h, chat.id), review.id)) as ThreadView
  expect(view).toEqual({
    thread: review.id,
    name: "review r1",
    sop: "review",
    status: "idle",
    waiting_on: [],
    note: null,
    run: { status: "waiting", at: ["verdict", "heard"], failure: null },
  })
  for (const s of [chat, review]) await h.harness.end(s.id)
})

test("list names the SOPs the employee may start from the caller, with their descriptions, never one up its chain", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  const chat = await chatOf(h)
  const all = ["review", "triage", "summarize", "verdict"]
  const listed = await h.harness.sops.list(caller(h, chat.id))
  expect(listed.sops.map((each) => each.sop)).toEqual(all)
  expect(listed.sops.find((each) => each.sop === "triage")?.description).toBe("Sort a change.")
  expect(listed.note).toBeUndefined()
  const review = await startFrom(h, chat.id, "review", { change: "PR 1" })
  expect((await h.harness.sops.list(caller(h, review.id))).sops.map((each) => each.sop)).toEqual(["triage", "summarize", "verdict"])
  for (const s of [chat, review]) await h.harness.end(s.id)
})

/** Ann, a person beside lan under the CEO: off minh's chain, she may chat with minh but not start his SOPs. */
const ANN = { "people/ann/person.yaml": { handle: "ann", name: "Ann", kind: "human", title: "Designer", manager: CEO } }

/** What minh is told when he would start an SOP for ann. */
const FOR_ANN =
  "you act here for @ann, who may not start your SOPs: only the CEO or someone you report to, directly or up the " +
  `chain, may (@lan or @${CEO}). Tell @ann to ask one of them.`

test("list from a chat whose person is off the employee's chain still names its SOPs, and says none starts for them", async () => {
  const fake = await fakeLlm()
  const h = await office(fake, ANN)
  const hers = await chatOf(h, "minh", "ann")
  const listed = await h.harness.sops.list(caller(h, hers.id))
  expect(listed.sops.map((each) => each.sop)).toEqual(["review", "triage", "summarize", "verdict"])
  expect(listed.note).toBe(`None of these can start from here: ${FOR_ANN}`)
  await h.harness.end(hers.id)
})

test("the employee's sop_start held by an ask rule waits on its person's card: Yes starts the thread, No starts nothing", async () => {
  const fake = await fakeLlm()
  const call = (change: string) => ({ tool_calls: [{ name: "sop_start", arguments: { sop: "review", inputs: { change } } }] })
  fake.script(
    { match: "approve this one", ...call("PR 1") },
    { match: "review r1", content: "Started." },
    { match: "and this one", ...call("PR 2") },
    { match: "said no", content: "Not started." },
  )
  const rules = stringify({ rules: [{ effect: "ask", kind: "tool", pattern: "host sop start review" }] })
  const h = await office(fake, { "rules.yaml": rules })
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "approve this one", { by: CEO })
  const yes = await card(h, chat.id, "approval")
  expect([yes.addressee, yes.approval?.reason]).toEqual([CEO, "an ask rule: host sop start review"])
  expect(h.store.listSessions({ kind: "sop" })).toEqual([])
  await h.harness.answer(yes.id, YES, "option", { by: CEO })
  await waitFor(() => texts(h, chat.id).includes("Started.") && status(h, chat.id) === "idle", { what: "the start" })
  const [thread] = h.store.listSessions({ kind: "sop" })
  expect(thread).toMatchObject({ opened_by: CEO, start_key: yes.call_id, started_from: { session_id: chat.id } })
  await h.harness.prompt(chat.id, "and this one", { by: CEO })
  const no = await waitFor(() => h.store.listQuestions({ sessionId: chat.id, status: "open", source: "approval" })[0], {
    what: "the second card",
  })
  await h.harness.answer(no.id, "No, not now", "text", { by: CEO })
  await waitFor(() => texts(h, chat.id).includes("Not started.") && status(h, chat.id) === "idle", { what: "the refusal" })
  expect(h.store.listSessions({ kind: "sop" })).toHaveLength(1)
  for (const s of [chat, thread!]) await h.harness.end(s.id)
})

test("an sop_start a crash cut off after it started its thread isn't sent again in ask mode, and the employee reads that it may have run", async () => {
  const fake = await fakeLlm()
  fake.script(
    { match: "start a review", tool_calls: [{ name: "sop_start", arguments: { sop: "review", inputs: { change: "PR 1" } } }] },
    { match: "You work in the office alongside", content: "I'll look for it first." },
  )
  // The office starts the thread, and its worker dies before it hears so.
  const original = Sops.prototype.start
  const spy = spyOn(Sops.prototype, "start").mockImplementation(async function (this: Sops, ...args) {
    await original.apply(this, args)
    return new Promise(() => {})
  })
  onTestFinished(() => spy.mockRestore())
  const h = await office(fake)
  const chat = await chatOf(h)
  expect(h.store.getSession(chat.id)!.mode).toBe("auto")
  await h.harness.prompt(chat.id, "start a review", { by: CEO })
  const thread = await waitFor(() => h.store.listSessions({ kind: "sop" })[0], { what: "the thread" })
  await h.harness.setMode(chat.id, "ask", { by: CEO })
  h.registry.get(chat.id)!.kill()
  await waitFor(() => texts(h, chat.id).includes("I'll look for it first.") && status(h, chat.id) === "idle", {
    what: "the reply",
  })
  expect(h.store.listSessions({ kind: "sop" }).map((s) => s.id)).toEqual([thread.id])
  const asked = JSON.stringify(fake.requests().at(-1)!.messages)
  // Yian's words first: the call may have run; then the office's, why it wasn't sent again.
  expect(asked).toContain(
    "The tool call was interrupted; its outcome is unknown. Check its effect before retrying. It wasn't sent again: it now needs approval.",
  )
  expect(asked).not.toContain("Not run")
  for (const s of [chat, thread]) await h.harness.end(s.id)
})

test("a start typed in a chat by anyone but its approver is outside the chat's subtree, its own starts too; the approver's and the employee's are inside", async () => {
  const fake = await fakeLlm()
  const h = await office(fake)
  // lan's chat: the CEO is one of its people, but not its approver.
  const chat = await chatOf(h, "minh", "lan")
  h.store.updateSession(chat.id, { mode: "ask" })
  const runId = h.store.getSession(chat.id)!.run_ids.at(-1)!
  // The CEO's start answers to the CEO, in auto: the chat's employee must not reach it from an ask-mode chat.
  const ceos = await h.harness.startSop("review", { change: "PR 1" }, { session: chat.id, runId, typedBy: CEO })
  const below = await startFrom(h, ceos.id, "triage", { change: "PR 2" })
  const lans = await h.harness.startSop("review", { change: "PR 3" }, { session: chat.id, runId, typedBy: "lan" })
  h.store.updateSession(chat.id, { mode: "default" })
  const mine = await startFrom(h, chat.id, "review", { change: "PR 4" })
  h.store.updateSession(chat.id, { mode: "ask" })
  const from = caller(h, chat.id)
  const seen = (await h.harness.sops.status(from)) as ThreadView[]
  expect(seen.map((view) => view.thread).sort()).toEqual([lans.id, mine.id].sort())
  for (const id of [ceos.id, below.id]) {
    expect(await refusal(h.harness.sops.status(from, id))).toEqual(unknown(id))
    expect(await refusal(h.harness.sops.message(from, callOf(h, chat.id), id, "stop that"))).toEqual(unknown(id))
    expect(await refusal(h.harness.sops.stop(from, id))).toEqual(unknown(id))
    expect(status(h, id)).not.toBe("ended")
    expect(keyedSends(h, id)).toEqual([])
  }
  // Its own employee starts are below it.
  expect(((await h.harness.sops.status(caller(h, ceos.id))) as ThreadView[]).map((view) => view.thread)).toEqual([below.id])
  // Still linked to the chat, so the chat hears its end.
  expect(h.store.getSession(ceos.id)!.started_from).toMatchObject({ session_id: chat.id, trusted: false })
  for (const s of [chat, lans, below, ceos, mine]) await h.harness.end(s.id).catch(() => {})
})

/** The JSON Schema of tool `name` as the model saw it in `request`. */
function parametersOf(request: Record<string, unknown> | undefined, name: string): Record<string, any> | undefined {
  const tools = (request?.tools ?? []) as { function: { name: string; parameters: Record<string, any> } }[]
  return tools.find((tool) => tool.function.name === name)?.function.parameters
}

/** Writes `files` (by repo path, as text) to the company repo and commits them: HEAD moves. */
async function commit(h: HarnessOffice, files: Record<string, string>): Promise<void> {
  const root = h.office.git.root
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), text)
  git(root, "add", "-A")
  git(root, "commit", "-qm", "the company moves on")
}

test("the employee's sop_start takes the SOPs of its chat's commit, each one's inputs by its schema, and starts a thread", async () => {
  const fake = await fakeLlm()
  const start = { name: "sop_start", arguments: { sop: "review", inputs: { change: "PR 1" } } }
  fake.script(
    { match: "start a review", tool_calls: [start] },
    { match: "review r1", content: "Started." },
    { match: "and now", content: "Noted." },
    { match: "a new chat", content: "Hello." },
  )
  const h = await office(fake)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "start a review", { by: CEO })
  await waitFor(() => texts(h, chat.id).includes("Started.") && status(h, chat.id) === "idle", { what: "the start" })
  const [thread] = h.store.listSessions({ kind: "sop" })
  expect(thread).toMatchObject({
    sop: { name: "review", inputs: { change: "PR 1" } },
    opened_by: CEO,
    started_from: { session_id: chat.id, trusted: true },
  })
  const seen = parametersOf(fake.requests()[0], "sop_start")!
  const sops = ["review", "triage", "summarize", "verdict"]
  expect(seen.properties.sop.enum).toEqual(sops)
  expect(seen.properties.inputs.anyOf.map((branch: { title: string }) => branch.title)).toEqual(sops)
  expect(seen.properties.inputs.anyOf[0].properties).toEqual({ change: { title: "Change", type: "string" } })
  // HEAD lists one more: the chat's runs keep the tools of its commit, which Yian holds a resumed run to; a new chat
  // gets HEAD's.
  await commit(h, {
    "people/minh/later.yaml": TASK_SOP.replace("id: summarize\nname: summarize", "id: later\nname: later"),
    "people/minh/person.yaml": stringify(person("minh", {
      sops: [...sops, "later"].map((name) => ({ flow: `${name}.yaml` })),
    })),
  })
  await h.harness.prompt(chat.id, "and now", { by: CEO })
  await waitFor(() => texts(h, chat.id).includes("Noted.") && status(h, chat.id) === "idle", { what: "the next turn" })
  expect(parametersOf(fake.requests().at(-1), "sop_start")).toEqual(seen)
  const fresh = await chatOf(h)
  await h.harness.prompt(fresh.id, "a new chat", { by: CEO })
  await waitFor(() => texts(h, fresh.id).includes("Hello."), { what: "the new chat's reply" })
  expect(parametersOf(fake.requests().at(-1), "sop_start")!.properties.sop.enum).toEqual([...sops, "later"])
  for (const s of [chat, fresh, thread!]) await h.harness.end(s.id).catch(() => {})
})

test("inputs that don't fit come back to the model as sop_start's error, and nothing starts", async () => {
  const fake = await fakeLlm()
  fake.script(
    { match: "start a summary", tool_calls: [{ name: "sop_start", arguments: { sop: "summarize", inputs: {} } }] },
    { match: "inputs don't fit", content: "I'll say what to sum up." },
  )
  const h = await office(fake)
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "start a summary", { by: CEO })
  await waitFor(() => texts(h, chat.id).includes("I'll say what to sum up."), { what: "the refusal" })
  expect(JSON.stringify(fake.requests().at(-1))).toContain(
    "error: the SOP summarize's inputs don't fit: required input 'task' is unbound",
  )
  expect(h.store.listSessions({ kind: "sop" })).toEqual([])
  await h.harness.end(chat.id)
})

test("in ask mode or under an ask rule, the employee's sop_start for a person off its chain asks no card: the chain's error, no rule", async () => {
  const fake = await fakeLlm()
  const call = { tool_calls: [{ name: "sop_start", arguments: { sop: "review", inputs: { change: "PR 1" } } }] }
  fake.script(
    { match: "start a review", ...call },
    { match: "may not start your SOPs", content: "I'll tell Ann." },
    { match: "start one more", ...call },
    { match: "may not start your SOPs", content: "I'll tell Ann again." },
  )
  const rules = stringify({ rules: [{ effect: "ask", kind: "tool", pattern: "host sop start review" }] })
  const h = await office(fake, { ...ANN, "rules.yaml": rules })
  const head = await h.office.git.head()
  const hers = await chatOf(h, "minh", "ann")
  // Under the ask rule, in auto; then in ask mode, whose card would offer "always".
  await h.harness.prompt(hers.id, "start a review", { by: "ann" })
  await waitFor(() => texts(h, hers.id).includes("I'll tell Ann.") && status(h, hers.id) === "idle", { what: "the refusal" })
  await h.harness.setMode(hers.id, "ask", { by: "ann" })
  await h.harness.prompt(hers.id, "start one more", { by: "ann" })
  await waitFor(() => texts(h, hers.id).includes("I'll tell Ann again.") && status(h, hers.id) === "idle", {
    what: "the second refusal",
  })
  // Both calls came back with the chain's error, which the last request holds.
  expect(JSON.stringify(fake.requests().at(-1)).split(FOR_ANN)).toHaveLength(3)
  expect(h.store.listQuestions({ sessionId: hers.id, source: "approval" })).toEqual([])
  expect(await h.office.git.head()).toBe(head)
  expect(h.store.listSessions({ kind: "sop" })).toEqual([])
  await h.harness.end(hers.id)
})

test("in ask mode the employee's sop_start for a person on its chain, or the CEO, still asks them, and always writes the rule", async () => {
  const fake = await fakeLlm()
  const call = (sop: string) => ({ tool_calls: [{ name: "sop_start", arguments: { sop, inputs: { change: "PR 1" } } }] })
  fake.script(
    { match: "start a review", ...call("review") },
    { match: "review r1", content: "Started." },
    { match: "start a triage", ...call("triage") },
    { match: "triage r1", content: "Started too." },
  )
  const h = await office(fake)
  const company = h.office.git.root
  for (const [by, sop, prompt, reply] of [
    ["lan", "review", "start a review", "Started."],
    [CEO, "triage", "start a triage", "Started too."],
  ] as const) {
    const chat = await chatOf(h, "minh", by)
    await h.harness.setMode(chat.id, "ask", { by })
    await h.harness.prompt(chat.id, prompt, { by })
    const asked = await card(h, chat.id, "approval")
    const always = alwaysOption([`host sop start ${sop}`], "minh")
    expect([asked.addressee, asked.approval?.reason, asked.options.at(-1)]).toEqual([by, "Ask mode", always])
    await h.harness.answer(asked.id, always, "option", { by })
    await waitFor(() => texts(h, chat.id).includes(reply) && status(h, chat.id) === "idle", { what: "the start" })
    const rules = parse(git(company, "show", "HEAD:people/minh/rules.yaml")) as { rules: Record<string, unknown>[] }
    expect(rules.rules.at(-1)).toMatchObject({ effect: "allow", kind: "tool", pattern: `host sop start ${sop}`, by })
    await h.harness.end(chat.id)
  }
  expect(h.store.listSessions({ kind: "sop" }).map((s) => [s.sop?.name, s.opened_by]).sort()).toEqual([
    ["review", "lan"],
    ["triage", CEO],
  ])
  for (const s of h.store.listSessions({ kind: "sop" })) await h.harness.end(s.id).catch(() => {})
})

test("the employee's sop_start from a chat whose person is off its chain comes back as its error, saying who may, and nothing starts", async () => {
  const fake = await fakeLlm()
  fake.script(
    { match: "start a review", tool_calls: [{ name: "sop_start", arguments: { sop: "review", inputs: { change: "PR 1" } } }] },
    { match: "may not start your SOPs", content: "I'll tell Ann." },
  )
  const h = await office(fake, ANN)
  const chat = await chatOf(h, "minh", "ann")
  await h.harness.prompt(chat.id, "start a review", { by: "ann" })
  await waitFor(() => texts(h, chat.id).includes("I'll tell Ann.") && status(h, chat.id) === "idle", { what: "the refusal" })
  expect(JSON.stringify(fake.requests().at(-1))).toContain(`error: ${FOR_ANN}`)
  expect(h.store.listSessions({ kind: "sop" })).toEqual([])
  await h.harness.end(chat.id)
})

test("an employee who lists no SOP has an empty sop group: its chat offers no SOP tool", async () => {
  const fake = await fakeLlm()
  fake.script({ match: "hello", content: "Hi." })
  const h = await office(fake, { "people/minh/person.yaml": person("minh") })
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "hello", { by: CEO })
  await waitFor(() => texts(h, chat.id).includes("Hi."), { what: "the reply" })
  const names = ((fake.requests()[0]!.tools ?? []) as { function: { name: string } }[]).map((tool) => tool.function.name)
  expect(names.filter((name) => name.startsWith("sop_"))).toEqual([])
  expect(names).toContain("company_ask_question")
  await h.harness.end(chat.id)
})

test("a deny rule on host sop start <name> refuses the employee's sop_start of that SOP before the office hears of it", async () => {
  const fake = await fakeLlm()
  const call = (sop: string) => ({ tool_calls: [{ name: "sop_start", arguments: { sop, inputs: { change: "PR 1" } } }] })
  fake.script(
    { match: "start a review", ...call("review") },
    { match: "a deny rule", content: "Refused." },
    { match: "start a triage", ...call("triage") },
    { match: "triage r1", content: "Started." },
  )
  const rules = stringify({ rules: [{ effect: "deny", kind: "tool", pattern: "host sop start review" }] })
  const h = await office(fake, { "rules.yaml": rules })
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "start a review", { by: CEO })
  await waitFor(() => texts(h, chat.id).includes("Refused.") && status(h, chat.id) === "idle", { what: "the refusal" })
  expect(JSON.stringify(fake.requests().at(-1))).toContain("Not run: a deny rule: host sop start review.")
  expect(h.store.listSessions({ kind: "sop" })).toEqual([])
  // Another SOP's start isn't the rule's.
  await h.harness.prompt(chat.id, "start a triage", { by: CEO })
  await waitFor(() => texts(h, chat.id).includes("Started."), { what: "the triage" })
  expect(h.store.listSessions({ kind: "sop" }).map((s) => s.sop?.name)).toEqual(["triage"])
  for (const s of [chat, ...h.store.listSessions({ kind: "sop" })]) await h.harness.end(s.id).catch(() => {})
})

test("an SOP whose input is a record type is started by the model through the schema's $defs, moved to the root", async () => {
  const PLAN = `id: plan
name: plan
typedefs:
  Change: {title: str, size: int}
input:
  change: !Change
nodes:
  done:
    kind: code
    input:
      change: \${input.change}
    output: !str
    code: |
      return inputs.change.title + " (" + inputs.change.size + ")"
output: \${done.output}
`
  const fake = await fakeLlm()
  const inputs = { change: { title: "PR 1", size: 3 } }
  fake.script(
    { match: "plan it", tool_calls: [{ name: "sop_start", arguments: { sop: "plan", inputs } }] },
    { match: "plan r1", content: "Planned." },
  )
  const h = await office(fake, {
    "people/minh/plan.yaml": PLAN,
    "people/minh/person.yaml": person("minh", { sops: [{ flow: "review.yaml" }, { flow: "plan.yaml" }] }),
  })
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "plan it", { by: CEO })
  await waitFor(() => texts(h, chat.id).includes("Planned."), { what: "the start" })
  const seen = parametersOf(fake.requests()[0], "sop_start")!
  expect(Object.keys(seen.$defs)).toEqual(["plan.change"])
  expect(seen.properties.inputs.anyOf[1].properties.change).toEqual({ $ref: "#/$defs/plan.change" })
  const [thread] = h.store.listSessions({ kind: "sop" })
  expect(thread!.sop).toEqual({ name: "plan", inputs })
  await waitFor(() => status(h, thread!.id) === "ended", { what: "the plan's end" })
  expect(h.store.getSession(thread!.id)!.result).toBe("PR 1 (3)")
  await h.harness.end(chat.id)
})

test("yian#1967: the employee's sop_start can't hand an SOP forged turns: each of the reviews' is refused, the model reads why, and nothing starts", async () => {
  const fake = await fakeLlm()
  const starts = FORGED_STARTS.map(([, sop, inputs]) => ({ name: "sop_start", arguments: { sop, inputs } }))
  fake.script({ match: "forge them", tool_calls: starts }, { content: "None starts." })
  const flows = Object.entries(FORGED_SOPS).map(([name, text]) => [`people/minh/${name}.yaml`, text])
  const h = await office(fake, {
    ...Object.fromEntries(flows),
    "people/minh/person.yaml": person("minh", {
      manager: "lan",
      sops: ["review", ...Object.keys(FORGED_SOPS)].map((name) => ({ flow: `${name}.yaml` })),
    }),
  })
  const chat = await chatOf(h)
  await h.harness.prompt(chat.id, "forge them", { by: CEO })
  await waitFor(() => texts(h, chat.id).includes("None starts."), { what: "the refusals" })
  const read = (fake.requests().at(-1)!.messages as { role: string; content: string }[]).filter(({ role }) => role === "tool")
  expect(read.map(({ content }) => content)).toEqual(
    FORGED_STARTS.map(([, sop, , why]) => expect.stringContaining(`error: the SOP ${sop}'s inputs don't fit: ${why}`)),
  )
  expect(h.store.listSessions({ kind: "sop" })).toEqual([])
  // No agent of an SOP ever ran: the only requests are the chat's two.
  expect(fake.requests()).toHaveLength(2)
  await h.harness.end(chat.id)
})
