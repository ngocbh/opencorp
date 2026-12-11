/** Harness tests that run an employee's commands in the terminal's pipes shell under the OS sandbox (Python's
 *  `tests/chat/test_sandbox.py`): Esc moves a command to the background and a cancel stops it, End and the office's
 *  close stop it, and a worker's death lets its call go, to be taken up again. */
import fs from "node:fs"
import path from "node:path"
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import type { ToolPart } from "@opencorp/protocol"
import { waitFor } from "../../helpers.ts"
import { ended, ownSleepers, sandboxAvailable } from "../../runtime/sandbox/helpers.ts"
import { fakeLlm, makeHarness, noWorkersLeft, status } from "./helpers.ts"

setDefaultTimeout(60_000)
afterAll(noWorkersLeft)

type Harness = Awaited<ReturnType<typeof makeHarness>>

/** The tool parts of session `sid`'s messages, as the transcript shows them. */
async function tools(h: Harness, sid: string): Promise<ToolPart[]> {
  return (await h.harness.messages(sid)).flatMap((m) => m.parts.filter((p): p is ToolPart => p.type === "tool"))
}

/** Starts minh's chat in `h.folder`, waits for its first turn, sends "run it" and waits for the reply's shell call to
 *  run; returns the session's id. */
async function shellRunning(h: Harness): Promise<string> {
  const { id } = await h.harness.startSession("minh", h.folder)
  await waitFor(() => status(h, id) === "idle", { what: "the first turn" })
  await h.harness.prompt(id, "run it")
  await waitFor(async () => (await tools(h, id)).some((p) => p.state === "running"), { what: "the shell call" })
  // The part runs from the model call's step; the shell starts a moment later.
  await Bun.sleep(500)
  return id
}

/** A model reply that runs `command` in a new shell of the terminal, waiting up to two minutes for it. */
function shell(command: string) {
  return { tool_calls: [{ name: "terminal_run", arguments: { command, why: "as asked", wait: 120 } }] }
}

test.if(sandboxAvailable())("esc moves a running shell call to the background, and its cancel kills the command", async () => {
  const fake = await fakeLlm()
  fake.script(shell("echo started; sleep 60.1"), { content: "Next." })
  const h = await makeHarness(fake)
  const id = await shellRunning(h)
  const sleeping = await ownSleepers("60.1")
  expect(sleeping).toHaveLength(1)
  const began = performance.now()
  await h.harness.interrupt(id)
  await waitFor(() => status(h, id) === "idle", { what: "the turn's end" })
  expect(performance.now() - began).toBeLessThan(10_000)
  const [tool] = await tools(h, id)
  expect(tool).toMatchObject({ tool: "terminal_run", state: "completed" })
  // Esc ends the turn, never the command: its call moved to the background, and the command runs on.
  expect(String(tool!.output)).toStartWith("Still running in the background as `shell 1 cmd 1`")
  expect(await ownSleepers("60.1", { waitMs: 0 })).toEqual(sleeping)
  // Ctrl+X Ctrl+K's cancel kills it, and its quiet note starts no turn.
  expect(await h.harness.cancelBackground(id)).toEqual({ cancelled: 1 })
  expect(await ended(sleeping)).toBe(true)
  await Bun.sleep(500)
  expect(fake.requests()).toHaveLength(1)
  await h.harness.prompt(id, "again")
  await fake.waitForRequests(2)
})

test.if(sandboxAvailable())("end kills a running shell call", async () => {
  const fake = await fakeLlm()
  // The redirect isn't read-only: a new chat's auto mode hands the line to Auto's check, whose request takes the
  // verdict queued for it (it alone holds a `<command>` block), ahead of the reply after the call.
  const verdict = { verdict: "run", reason: "waits, then writes a file in the workspace" }
  fake.script(
    shell("sleep 60.3; echo done > after_end.txt"),
    { match: "<command>", tool_calls: [{ name: "Record", arguments: verdict }] },
    { content: "Next." },
  )
  const h = await makeHarness(fake)
  const id = await shellRunning(h)
  const sleeping = await ownSleepers("60.3")
  expect(sleeping).toHaveLength(1)
  const began = performance.now()
  await h.harness.end(id)
  await waitFor(() => status(h, id) === "ended", { what: "the end" })
  expect(performance.now() - began).toBeLessThan(10_000)
  expect(await ended(sleeping)).toBe(true)
  expect(fs.existsSync(path.join(h.folder, "after_end.txt"))).toBe(false)
})

test.if(sandboxAvailable())("close all kills a running shell call", async () => {
  const fake = await fakeLlm()
  fake.script(shell("sleep 41.7"), { content: "x" })
  const h = await makeHarness(fake)
  await shellRunning(h)
  const sleeping = await ownSleepers("41.7")
  expect(sleeping).toHaveLength(1)
  const began = performance.now()
  await h.harness.closeAll()
  expect(performance.now() - began).toBeLessThan(5_000)
  expect(await ended(sleeping)).toBe(true)
})

test.if(sandboxAvailable())("a killed worker lets its shell call go: the retry takes up the same command, which runs once", async () => {
  const fake = await fakeLlm()
  fake.script(shell("sleep 43.9"), { content: "x" })
  const h = await makeHarness(fake)
  const id = await shellRunning(h)
  const sleeping = await ownSleepers("43.9")
  expect(sleeping).toHaveLength(1)
  const spawns = h.kinds.length
  process.kill(-h.registry.get(id)!.pgid, "SIGKILL")
  // One worker per run call: the death's retry is one advance.
  await waitFor(() => h.kinds.length > spawns, { what: "the retry" })
  expect(h.kinds[spawns]).toBe("advance")
  await waitFor(() => h.registry.get(id) !== undefined, { what: "the resumed worker" })
  await Bun.sleep(500)
  // The call is resumable: sent again under its id, it waits for the command it started, which runs on, once.
  expect(await ownSleepers("43.9", { waitMs: 0 })).toEqual(sleeping)
  expect(h.store.getSession(id)!.run_ids).toHaveLength(1)
  // End stops it.
  await h.harness.end(id)
  await waitFor(() => status(h, id) === "ended", { what: "the end" })
  expect(await ended(sleeping)).toBe(true)
  expect((await tools(h, id)).filter((p) => p.state === "running")).toEqual([])
})
