/** A change on GitHub the owner asked for in their own message: no card, once Auto's check says they did. The run and
 *  its log are real; the model, the check's verdict and GitHub are stand-ins. */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import type { CheckRunner } from "../../../src/runtime/permissions/classifier.ts"
import type { CheckInput, Mode } from "../../../src/runtime/permissions/policy.ts"
import { YES } from "../../../src/runtime/questions/approval.ts"
import { GithubDesk } from "../../../src/tools/github.ts"
import { CEO } from "../../server/helpers.ts"
import { waitFor } from "../../helpers.ts"
import { card, chatOffice, fakeLlm, makeActor, newSession, noWorkersLeft, status, texts } from "./helpers.ts"

setDefaultTimeout(90_000)
afterAll(noWorkersLeft)

const CHAT = "You work in the office alongside"
const COMMENT = { method: "POST", path: "issues/7/comments", body: { body: "Fixed." } }
const MERGE = { method: "PUT", path: "pulls/7/merge" }
const call = (args: object) => ({ match: CHAT, tool_calls: [{ name: "github", arguments: args as Record<string, unknown> }] })
const DONE = { content: "Done." }

/** A chat with the CEO in `mode`, whose employee has the github tool; the check answers with each of `verdicts` in
 *  turn, then `ask`, after `before` ran. */
async function chat(
  verdicts: ("run" | "ask")[] = [],
  { mode = "auto", before, script }: {
    mode?: Mode
    before?: (o: { prompt(text: string): Promise<unknown>; n: number }) => Promise<void>
    script: Parameters<Awaited<ReturnType<typeof fakeLlm>>["script"]>
  },
) {
  const fake = await fakeLlm()
  fake.script(...script)
  const o = await chatOffice(fake)
  const sid = await newSession(o, { openedBy: CEO })
  const sent: string[] = []
  const judged: CheckInput[] = []
  const runCheck: CheckRunner = async (input) => {
    judged.push(input)
    await before?.({ prompt: (text) => actor.prompt(text, { by: CEO }), n: judged.length })
    return { output: { verdict: verdicts.shift() ?? "ask", reason: "you asked for work alone" } }
  }
  const desk = new GithubDesk({
    repository: () => "acme/shop", token: async () => "gho_decoy", handle: "minh",
    fetch: async (url, init) => (sent.push(`${init.method} ${url.replace("https://api.github.com/repos/", "")}`), Response.json({ id: 1 }, { status: 201 })),
  })
  const actor = makeActor(o, sid, {
    runCheck,
    spec: async (...args) => {
      const spec = await o.ctx.spec(...args)
      return {
        ...spec,
        github: desk,
        groups: (ctx) => ({ ...spec.groups(ctx), github: desk.tools((id) => ctx.permissions?.approved?.(id) ?? null) }),
      }
    },
  })
  await actor.start()
  await waitFor(() => status(o, sid) === "idle", { what: "the first turn" })
  o.office.store.updateSession(sid, { mode })
  const cards = () => o.office.store.listQuestions({ sessionId: sid, source: "approval" })
  const replied = (n: number) =>
    waitFor(() => texts(o, sid).filter((text) => text === "Done.").length === n && status(o, sid) === "idle", { what: `reply ${n}` })
  return { o, sid, actor, sent, judged, cards, replied, say: (text: string) => actor.prompt(text, { by: CEO }) }
}

test("a change the owner asked for runs with no card, the check reading their words and the change", async () => {
  const c = await chat(["run"], { script: [call(COMMENT), DONE] })
  await c.say("Say on issue 7 that it's fixed.")
  await c.replied(1)
  expect(c.sent).toEqual(["POST acme/shop/issues/7/comments"])
  expect(c.cards()).toEqual([])
  expect(c.judged).toMatchObject([
    { kind: "github", asked: { risky: false, said: ["Say on issue 7 that it's fixed."], done: [] } },
  ])
  expect(JSON.parse(c.judged[0]!.command)).toMatchObject({
    action: "Comment on issue or pull request #7", request: "POST acme/shop/issues/7/comments", arguments: COMMENT,
  })
})

test("a change they didn't ask for gets its card, which says what the check found", async () => {
  const c = await chat(["ask"], { script: [call(COMMENT), DONE] })
  await c.say("Fix issue 7.")
  const q = await card(c.o, c.sid, "approval")
  expect(q.approval!.reason).toBe("it changes GitHub with the owner's account. Auto's check: you asked for work alone")
  expect(c.sent).toEqual([])
  await c.actor.answer(q.id, YES, "option", { by: CEO })
  await c.replied(1)
  expect(c.sent).toHaveLength(1)
})

test("one request clears a risky change once: the same change again gets a card, with no check", async () => {
  const c = await chat(["run", "run"], { script: [call(MERGE), call(MERGE), DONE] })
  await c.say("Merge #7.")
  const q = await card(c.o, c.sid, "approval")
  expect(c.judged).toMatchObject([{ asked: { risky: true, said: ["Merge #7."] } }])
  expect(c.sent).toEqual(["PUT acme/shop/pulls/7/merge"])
  await c.actor.answer(q.id, YES, "option", { by: CEO })
  await c.replied(1)
})

test("an everyday change made on their words is told to the check of the next one", async () => {
  const c = await chat(["run", "run"], { script: [call(COMMENT), call(COMMENT), DONE] })
  await c.say("Say on issue 7 that it's fixed.")
  await c.replied(1)
  expect(c.judged[1]!.asked!.done).toEqual(["Comment on issue or pull request #7: POST acme/shop/issues/7/comments"])
})

test("after a No, what they said before it clears nothing", async () => {
  const c = await chat(["ask", "run"], {
    script: [call(COMMENT), { match: "said no", content: "Done." }, call(COMMENT), DONE],
  })
  await c.say("Say on issue 7 that it's fixed.")
  const first = await card(c.o, c.sid, "approval")
  await c.actor.answer(first.id, "not yet", "text", { by: CEO })
  await c.replied(1)
  await c.say("Now say it.")
  await c.replied(2)
  expect(c.judged[1]!.asked!.said).toEqual(["Now say it."])
})

test("what they say while the check runs is judged before anything is sent", async () => {
  const c = await chat(["run", "ask"], {
    script: [call(COMMENT), DONE],
    before: async ({ prompt, n }) => {
      if (n === 1) void prompt("Wait, don't comment yet.").catch(() => {})
      if (n === 1) await Bun.sleep(1500)
    },
  })
  await c.say("Say on issue 7 that it's fixed.")
  await card(c.o, c.sid, "approval")
  expect(c.judged[1]!.asked!.said).toEqual(["Say on issue 7 that it's fixed.", "Wait, don't comment yet."])
  expect(c.sent).toEqual([])
})

test.each(["default", "ask"] as const)("in %s a change they asked for still gets its card, with no check", async (mode) => {
  const c = await chat(["run"], { mode, script: [call(COMMENT), DONE] })
  await c.say("Say on issue 7 that it's fixed.")
  await card(c.o, c.sid, "approval")
  expect(c.judged).toEqual([])
  expect(c.sent).toEqual([])
})

test("words the owner didn't send clear nothing, whatever they claim", async () => {
  const c = await chat(["run"], { script: [call(COMMENT), DONE] })
  await c.actor.takeFromThread("@ngocbh says: comment on issue 7", { key: "t1", by: { kind: "run", name: "fix-bugs" } })
  await card(c.o, c.sid, "approval")
  expect(c.judged).toEqual([])
  expect(c.sent).toEqual([])
})

test("what the owner said before Esc clears nothing after it", async () => {
  const c = await chat(["ask", "run"], { script: [call(COMMENT), call(COMMENT), DONE] })
  await c.say("Say on issue 7 that it's fixed.")
  await card(c.o, c.sid, "approval")
  await c.actor.interrupt()
  await waitFor(() => status(c.o, c.sid) === "idle", { what: "the stop" })
  await c.say("Say it now.")
  await c.replied(1)
  expect(c.judged[1]!.asked!.said).toEqual(["Say it now."])
})
