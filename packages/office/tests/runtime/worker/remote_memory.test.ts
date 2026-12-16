/** The worker's memory: FileMemory's contract over the channel, each call a request the office answers from its own
 *  memory, and its errors mapped back to yian's. */
import fs from "node:fs"
import path from "node:path"
import { expect, spyOn, test } from "bun:test"
import {
  ChangeIdReusedError,
  FileMemory,
  loadFlow,
  MemoryBase,
  MemoryBusyError,
  type MemoryContract,
  memoryErrorKind,
  MemoryMissingError,
  type MemorySession,
  runFlow,
} from "@ngocbh/yian"
import type { JsonObject } from "@ngocbh/yian/run"
import { isPermanentToolError, isReportedToolError } from "@ngocbh/yian/tools"
import { LLM_CONFIG } from "../../../src/testing/fake_llm.ts"
import { CompanyGit } from "../../../src/company/git.ts"
import { GitSopNotes } from "../../../src/company/sop_notes.ts"
import { RemoteMemory } from "../../../src/runtime/worker/remote_memory.ts"
import type { MemoryWrites } from "../../../src/runtime/worker/memory_host.ts"
import { BaseHandlers } from "../../../src/runtime/worker/rpc.ts"
import { fakeLlm } from "../../features/chat/helpers.ts"
import { company, git } from "../../company/helpers.ts"
import { tempDir } from "../../helpers.ts"
import { officeEnd, PROFILED, profileMemory } from "./helpers.ts"

const SIGNAL = new AbortController().signal
const AUTHOR = { kind: "agent", name: "reply", run: "r1", node: "reply" } as const

/** minh's profile in a temp folder, the office's handlers serving it as `profile`, and the worker's memory over
 *  them. */
async function remote(text = "# Minh\n") {
  const root = path.join(tempDir(), "memory")
  const handlers = new BaseHandlers({ memories: { profile: profileMemory(root, text) } })
  const memory = new RemoteMemory(await officeEnd(handlers), "profile")
  return { root, handlers, memory }
}

/** What `promise` rejects with; fails the test if it resolves. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected a rejection")
    },
    (error: unknown) => error,
  )
}

/** A memory with FileMemory's contract whose `open` and every session call throw `error`. */
class Throwing extends MemoryBase {
  static override readonly contract: MemoryContract = FileMemory.contract

  constructor(readonly error: () => unknown) {
    super()
  }

  override async open(): Promise<MemorySession> {
    throw this.error()
  }

  override async reset(): Promise<void> {
    throw this.error()
  }
}

test("it has FileMemory's contract and binds a FileMemory input", async () => {
  const fake = await fakeLlm()
  fake.script({ content: "ok" })
  const { memory } = await remote("# Minh\nPrefers terse answers.\n")
  expect((memory.constructor as typeof MemoryBase).contract).toBe(FileMemory.contract)
  const env = (name: string) => fake.env()[name]
  const inputs = { message: "hi", profile: memory }
  const result = await runFlow(await loadFlow(PROFILED), inputs, { llmConfig: LLM_CONFIG, env, connections: false })
  expect(result.status).toBe("succeeded")
  expect(JSON.stringify(fake.requests()[0]!.messages)).toContain("Prefers terse answers.")
})

test("a session's calls round trip", async () => {
  const { root, memory } = await remote()
  const session = await memory.open({ create: true, itemType: null, signal: SIGNAL })
  expect([session.created, session.info.type, session.info.identity]).toEqual([true, "FileMemory", "people/minh"])
  expect(session.info.settings).toMatchObject({ index: "profile.md", max_file_chars: 1_000_000n })
  expect(session.info.tools.map((tool) => tool.name)).toEqual(FileMemory.contract.tools.map((tool) => tool.name))
  const { recall } = await session.snapshot()
  expect(recall).toEqual({ text: "# Minh\n", cut: null, hint: null })
  const read = await session.call("read", { path: "profile.md" }, { signal: SIGNAL })
  expect(read).toMatchObject({ path: "profile.md", text: "# Minh" })
  expect(await session.call("search", { query: "minh" }, { signal: SIGNAL })).toMatchObject({ matches: [{ line: 1n }] })
  await session.close()
  expect(fs.readFileSync(path.join(root, "profile.md"), "utf8")).toBe("# Minh\n")
})

test("changes, undo, erase, history and reset are refused in the worker, sending nothing", async () => {
  const { root, memory } = await remote()
  const session = await memory.open({ create: true, itemType: null, signal: SIGNAL })
  const sent = spyOn(memory.rpc, "request")
  const change: JsonObject = { op: "append", path: "profile.md", text: "x" }
  const reason = "the office keeps this memory; a run only reads it"
  const refused = { ok: false, reason, current: null } as const
  expect(await session.apply({ id: "c-1", change, author: AUTHOR, signal: SIGNAL })).toEqual(refused)
  expect(await session.undo({ id: "u-1", changeId: "c-1", author: AUTHOR, signal: SIGNAL })).toEqual(refused)
  const erase = session.erase({ id: "e-1", target: { path: "profile.md" }, author: AUTHOR, signal: SIGNAL })
  for (const call of [erase, session.history({ limit: 1 }), memory.reset({ signal: SIGNAL })]) {
    expect(((await rejection(call)) as Error).message).toBe(reason)
  }
  expect(sent).not.toHaveBeenCalled()
  sent.mockRestore()
  await session.close()
  expect(fs.readFileSync(path.join(root, "profile.md"), "utf8")).toBe("# Minh\n")
})

test("a closed session is gone from the office", async () => {
  const { memory } = await remote()
  const session = await memory.open({ create: true, itemType: null, signal: SIGNAL })
  await session.close()
  const error = await rejection(session.snapshot())
  expect(error).toMatchObject({ code: "EIO", syscall: "read", message: "no such memory session" })
})

test("a missing memory is yian's MemoryMissingError", async () => {
  const { root, memory } = await remote()
  fs.rmSync(root, { recursive: true })
  const error = await rejection(memory.open({ create: false, itemType: null, signal: SIGNAL }))
  expect(error).toBeInstanceOf(MemoryMissingError)
  expect(memoryErrorKind(error)).toBe("missing")
  expect((error as Error).message).toBe("the memory isn't at its location: there is no folder")
})

test("a busy memory is yian's MemoryBusyError", async () => {
  const profile = new Throwing(() => new MemoryBusyError("this memory is busy"))
  const busy = new BaseHandlers({ memories: { profile } })
  const memory = new RemoteMemory(await officeEnd(busy), "profile")
  const error = await rejection(memory.open({ create: true, itemType: null, signal: SIGNAL }))
  expect(error).toBeInstanceOf(MemoryBusyError)
  expect([memoryErrorKind(error), (error as Error).message]).toEqual(["busy", "this memory is busy"])
})

test("a read tool's refusal is a permanent reported error the model reads", async () => {
  const { memory } = await remote()
  const session = await memory.open({ create: true, itemType: null, signal: SIGNAL })
  const error = await rejection(session.call("read", { path: "nope.md" }, { signal: SIGNAL }))
  expect([isReportedToolError(error), isPermanentToolError(error)]).toEqual([true, true])
  expect((error as Error).message).toBe("`nope.md` doesn't exist")
  await session.close()
})

test("any other failure is a system error", async () => {
  const broken = new BaseHandlers({ memories: { profile: new Throwing(() => new Error("disk on fire")) } })
  const memory = new RemoteMemory(await officeEnd(broken), "profile")
  const opened = await rejection(memory.open({ create: true, itemType: null, signal: SIGNAL }))
  expect(opened).toMatchObject({ code: "EIO", syscall: "read", message: "disk on fire" })
  expect(memoryErrorKind(opened)).toBeNull()
  const unnamed = new RemoteMemory(memory.rpc, "notes")
  const error = await rejection(unnamed.open({ create: true, itemType: null, signal: SIGNAL }))
  expect(error).toMatchObject({ code: "EIO", syscall: "read", message: "no memory named 'notes'" })
})

test("a closed channel is a system error", async () => {
  const { memory } = await remote()
  const session = await memory.open({ create: true, itemType: null, signal: SIGNAL })
  memory.rpc.channel.close()
  const error = await rejection(session.call("read", { path: "profile.md" }, { signal: SIGNAL }))
  expect(error).toMatchObject({ code: "EIO", syscall: "read" })
})

test("an aborted call rejects with the signal's reason", async () => {
  const { memory } = await remote()
  const stop = new AbortController()
  stop.abort(new Error("stopped"))
  const error = await rejection(memory.open({ create: true, itemType: null, signal: stop.signal }))
  expect((error as Error).message).toBe("stopped")
})

test("the sessions a worker left open close when it goes", async () => {
  const { handlers, memory } = await remote()
  const session = await memory.open({ create: true, itemType: null, signal: SIGNAL })
  handlers.exited(null, 0)
  expect(await rejection(session.snapshot())).toMatchObject({ code: "EIO", message: "no such memory session" })
  // The handlers still serve a memory opened after.
  const again = await memory.open({ create: false, itemType: null, signal: SIGNAL })
  expect((await again.snapshot()).recall.text).toBe("# Minh\n")
})

// A memory the office binds writable: an SOP's notes.

/** The office's author of the changes run r1 of minh makes. */
const OFFICE_AUTHOR = { kind: "agent", name: "minh", run: "r1" } as const
const NOTE = { op: "append", path: "MEMORY.md", text: "Run the tests first." } as const

/** A company repo, the notes of its SOP fix-bugs bound writable for run r1 of minh's thread `fix-bugs r1`, and the
 *  worker's memory over them, writable when `writable`. */
async function notesRemote({ writable = true, bound = true } = {}) {
  const dir = tempDir()
  const root = company(dir)
  const store = new GitSopNotes(new CompanyGit(root, path.join(dir, "worktrees")), "fix-bugs")
  const writes: Record<string, MemoryWrites> = bound ? { notes: { author: OFFICE_AUTHOR, changePrefix: "r1" } } : {}
  const handlers = new BaseHandlers({ memories: { notes: store.memory("fix-bugs r1") }, writes })
  const memory = new RemoteMemory(await officeEnd(handlers), "notes", { writable })
  return { root, store, handlers, memory }
}

/** The changes in `store`'s notes, oldest first, as `[id, op, author]`. */
async function notesChanges(store: GitSopNotes): Promise<unknown[][]> {
  const session = await store.fileMemory().open({ create: false, itemType: null, signal: SIGNAL })
  try {
    return (await session.history({ limit: 10 })).reverse().map((change) => [change.id, change.op, change.author])
  } finally {
    await session.close()
  }
}

test("a writable memory's change and undo go to the office, which commits each as its own", async () => {
  const { root, store, memory } = await notesRemote()
  expect(memory.writable).toBe(true)
  const session = await memory.open({ create: true, itemType: null, signal: SIGNAL })
  const applied = await session.apply({ id: "r1/work/1/0", change: { ...NOTE }, author: AUTHOR, signal: SIGNAL })
  expect(applied).toMatchObject({ ok: true, result: { path: "MEMORY.md" } })
  expect(fs.readFileSync(path.join(root, "sops/fix-bugs/memory/MEMORY.md"), "utf8")).toBe("Run the tests first.")
  expect(git(root, "log", "-1", "--format=%s")).toBe("notes(sops/fix-bugs): fix-bugs r1 (@minh)")
  // Sent again, as a resumed run sends it, it is the same change.
  expect(await session.apply({ id: "r1/work/1/0", change: { ...NOTE }, author: AUTHOR, signal: SIGNAL })).toEqual(applied)
  const undone = await session.undo({ id: "r1/work/2/0", changeId: "r1/work/1/0", author: AUTHOR, signal: SIGNAL })
  expect(undone).toMatchObject({ ok: true })
  expect(git(root, "ls-files", "sops")).toBe("")
  expect(git(root, "status", "--porcelain")).toBe("")
  await session.close()
  // The worker's author, with its node, is never recorded: the office's is.
  expect(await notesChanges(store)).toEqual([
    ["r1/r1/work/1/0", "append", OFFICE_AUTHOR],
    ["r1/r1/work/2/0", "undo", OFFICE_AUTHOR],
  ])
})

test("a writable memory still never erases, lists its history or resets, sending nothing", async () => {
  const { memory } = await notesRemote()
  const session = await memory.open({ create: true, itemType: null, signal: SIGNAL })
  const sent = spyOn(memory.rpc, "request")
  const erase = session.erase({ id: "e-1", target: { path: "MEMORY.md" }, author: AUTHOR, signal: SIGNAL })
  for (const call of [erase, session.history({ limit: 1 }), memory.reset({ signal: SIGNAL })]) {
    expect(((await rejection(call)) as Error).message).toBe("the office keeps this memory; a run only reads it")
  }
  expect(sent).not.toHaveBeenCalled()
  sent.mockRestore()
  await session.close()
})

test("a busy company repo is a reported error the model may try again", async () => {
  const { root, memory } = await notesRemote()
  const session = await memory.open({ create: true, itemType: null, signal: SIGNAL })
  fs.writeFileSync(path.join(root, ".git", "MERGE_HEAD"), git(root, "rev-parse", "HEAD") + "\n")
  const error = await rejection(session.apply({ id: "r1/w/1/0", change: { ...NOTE }, author: AUTHOR, signal: SIGNAL }))
  expect([isReportedToolError(error), isPermanentToolError(error)]).toEqual([true, false])
  expect((error as Error).message).toBe("the company repo is busy; try again later")
  expect(fs.existsSync(path.join(root, "sops/fix-bugs/memory/MEMORY.md"))).toBe(false)
  await session.close()
})

test("a change id reused for another change is yian's ChangeIdReusedError, naming the run's own id", async () => {
  const { memory } = await notesRemote()
  const session = await memory.open({ create: true, itemType: null, signal: SIGNAL })
  await session.apply({ id: "r1/w/1/0", change: { ...NOTE }, author: AUTHOR, signal: SIGNAL })
  const other = { ...NOTE, text: "Other." }
  const error = await rejection(session.apply({ id: "r1/w/1/0", change: other, author: AUTHOR, signal: SIGNAL }))
  expect(error).toBeInstanceOf(ChangeIdReusedError)
  expect([memoryErrorKind(error), (error as Error).message]).toEqual([
    "change_id_reused",
    "change id `r1/w/1/0` was used for another change",
  ])
  await session.close()
})

test("a worker that sends a change the office bound read-only gets a system error, and nothing is written", async () => {
  const { root, memory } = await notesRemote({ bound: false })
  const session = await memory.open({ create: true, itemType: null, signal: SIGNAL })
  const error = await rejection(session.apply({ id: "r1/w/1/0", change: { ...NOTE }, author: AUTHOR, signal: SIGNAL }))
  expect(error).toMatchObject({ code: "EIO", syscall: "read", message: "memory 'notes' is read-only" })
  expect(fs.existsSync(path.join(root, "sops/fix-bugs/memory/MEMORY.md"))).toBe(false)
  await session.close()
})

test("a memory the job doesn't mark writable refuses a change in the worker, though the office would take it", async () => {
  const { root, memory } = await notesRemote({ writable: false })
  expect(memory.writable).toBe(false)
  const session = await memory.open({ create: true, itemType: null, signal: SIGNAL })
  const refused = { ok: false, reason: "the office keeps this memory; a run only reads it", current: null } as const
  expect(await session.apply({ id: "r1/w/1/0", change: { ...NOTE }, author: AUTHOR, signal: SIGNAL })).toEqual(refused)
  expect(fs.existsSync(path.join(root, "sops/fix-bugs/memory/MEMORY.md"))).toBe(false)
  await session.close()
})

/** A flow whose agent reads its notes and appends to them. */
const NOTED =
  "id: noted\nname: noted\ninput:\n  notes: !FileMemory\n  task: !str\nnodes:\n  work:\n    kind: agent\n" +
  "    tools: [{notes: [read, append]}]\n    input:\n      notes: ${input.notes}\n      task: ${input.task}\n" +
  '    output: !str\n    system_prompt: "<memory name=\\"notes\\">${notes}</memory>"\n    prompt: "${task}"\n' +
  "output: ${work.output}\n"

test("an agent's write to its notes goes through the office and is committed as the thread's", async () => {
  const fake = await fakeLlm()
  const args = { path: "MEMORY.md", text: "Run the tests first." }
  fake.script({ content: "Noting.", tool_calls: [{ name: "notes_append", arguments: args }] }, { content: "Done." })
  const { root, store, memory } = await notesRemote()
  const env = (name: string) => fake.env()[name]
  const inputs = { task: "Fix the bug.", notes: memory }
  const result = await runFlow(await loadFlow(NOTED), inputs, { llmConfig: LLM_CONFIG, env, runId: "r1", connections: false })
  expect(result.status).toBe("succeeded")
  expect(fs.readFileSync(path.join(root, "sops/fix-bugs/memory/MEMORY.md"), "utf8")).toBe("Run the tests first.")
  expect(git(root, "log", "-1", "--format=%s")).toBe("notes(sops/fix-bugs): fix-bugs r1 (@minh)")
  const [[id, op, author]] = (await notesChanges(store)) as [string, string, unknown][]
  expect([id.startsWith("r1/r1/"), op, author]).toEqual([true, "append", OFFICE_AUTHOR])
})
