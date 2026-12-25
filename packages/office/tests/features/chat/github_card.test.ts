/** A change on GitHub in a chat: its card says what it acts on, a Yes sends it and a No doesn't. The run's worker is
 *  scripted and GitHub is a stand-in. */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { isPending, type GatedCall } from "@ngocbh/yian/tools"
import type { Mode } from "../../../src/runtime/permissions/policy.ts"
import { YES } from "../../../src/runtime/questions/approval.ts"
import { GithubDesk } from "../../../src/tools/github.ts"
import { CEO } from "../../server/helpers.ts"
import { waitFor } from "../../helpers.ts"
import { chatOffice, fakeLlm, makeActor, newSession, noWorkersLeft, scriptedWorker } from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

const COMMENT = { method: "POST", path: "issues/7/comments", body: { body: "Fixed." } }

/** A chat in `mode` whose employee has the github tool: `ask` puts a call of it to the gate and has yian hold it;
 *  `run` is the call itself, once released. */
async function chat(mode: Mode = "auto") {
  const o = await chatOffice(await fakeLlm())
  const workers = scriptedWorker(o)
  const sid = await newSession(o, { openedBy: CEO })
  o.office.store.updateSession(sid, { mode })
  const sent: string[] = []
  const desk = new GithubDesk({
    repository: () => "acme/shop", token: async () => "gho_decoy", handle: "minh",
    fetch: async (url, init) => (sent.push(`${init.method} ${url}`), Response.json({ id: 1 }, { status: 201 })),
  })
  const actor = makeActor(o, sid, {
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
  const { worker, handlers, given } = { ...workers[0]!, given: () => workers.flatMap((w) => w.given()) }
  const callId = `${actor.runId!}/chat#0/reply/1/0`
  const gate = (args: GatedCall["arguments"]) =>
    handlers.gateCall(worker, {
      callId, node: "chat#0/reply", tool: "github", source: { kind: "host", group: null, tool: "github" }, arguments: args,
      target: null, scopes: [], attempt: 1,
    })
  const ask = async (args: GatedCall["arguments"]) => {
    expect(isPending(await gate(args))).toBe(true)
    const data = { node_id: "chat#0/reply", call_id: callId, tool: "github" }
    handlers.event(worker, { type: "event", name: "CallHeld", data })
  }
  const run = async (args: Record<string, unknown>) => handlers.toolCall(worker, "github", "github", args, callId)
  const card = () => o.office.store.getQuestionByCall(callId)
  const delivered = (op: string) => waitFor(() => given().find((d) => d.op === op && "call_id" in d), { what: `a ${op}` })
  return { actor, gate, ask, run, card, delivered, sent }
}

test("a change waits on a card that names it, offering no rule, and a Yes sends it", async () => {
  const c = await chat()
  await c.ask(COMMENT)
  const card = await waitFor(() => c.card(), { what: "the card" })
  expect(card.approval).toMatchObject({
    kind: "tool", tool: "github", reason: "it changes GitHub with the owner's account", rules: [],
    target: {
      action: "Comment on issue or pull request #7", request: "POST acme/shop/issues/7/comments",
      signed: "By `minh` through OpenCorp",
    },
  })
  expect(card.options).toEqual([YES])
  // Not before the Yes, even if the call came.
  await expect(c.run(COMMENT)).rejects.toThrow("needs a person's Yes")
  await c.actor.answer(card.id, YES, "option", { by: CEO })
  await c.delivered("release")
  expect(await c.run(COMMENT)).toContain('"done": "Comment on issue or pull request #7"')
  expect(c.sent).toEqual(["POST https://api.github.com/repos/acme/shop/issues/7/comments"])
})

test("a No sends nothing, and the call can't run after it", async () => {
  const c = await chat("default")
  await c.ask(COMMENT)
  const card = await waitFor(() => c.card(), { what: "the card" })
  await c.actor.answer(card.id, "not yet", "text", { by: CEO })
  expect(await c.delivered("complete")).toMatchObject({ result: { output: 'Not run: @ngocbh said no: "not yet"' } })
  await expect(c.run(COMMENT)).rejects.toThrow("needs a person's Yes")
  expect(c.sent).toEqual([])
})

test("a change that couldn't run tells the employee why, with no card", async () => {
  const c = await chat()
  await c.ask({ method: "POST", path: "actions/runners/registration-token" })
  expect(await c.delivered("complete")).toMatchObject({ result: { output: expect.stringContaining("Not run: GitHub answers that with a credential") } })
  expect(c.card()).toBeUndefined()
})

test("dontAsk refuses a change without a card", async () => {
  const c = await chat("dontAsk")
  expect(await c.gate(COMMENT)).toMatchObject({ refuse: expect.stringContaining("it changes GitHub with the owner's account") })
  expect(c.card()).toBeUndefined()
})
