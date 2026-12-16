/** The run-log reader: a lazy, bounded index per log with its node table; node and record pages; plain reads only. */
import { expect, onTestFinished, spyOn, test } from "bun:test"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import {
  BIG_LINE,
  CHUNK,
  cost,
  CUT_CHARS,
  DEPTH_CAP,
  ERROR_KEPT,
  EVENT_BYTES,
  FIELD_CHARS,
  fitValues,
  FOLD_BYTES,
  HUGE_LINE,
  type Index,
  isDerived,
  LINE_CAP,
  lineEvent,
  logEvents,
  logStream,
  LRU_LOGS,
  nodePage,
  NotALog,
  PAGE_BYTES,
  PAGE_SCAN,
  readEvent,
  readEvents,
  rebuiltEvent,
  type ReadOn,
  readOn,
  refresh,
  RunLogReader,
  SCHEMA,
  SCOPE_ENDED,
  SPARSE_BYTES,
  SPARSE_EVERY,
  TOO_LARGE,
  UnreadableLog,
  UnsupportedSchema,
} from "../../../src/runtime/runs/reader.ts"
import { kindOf, recordedKinds } from "../../../src/runtime/runs/nodes.ts"
import { shortDir, tempDir } from "../../helpers.ts"
import {
  chatLog,
  CODED_LOOP_FLOW,
  CODED_LOOP_HELPERS,
  committed,
  configured,
  expanded,
  failed,
  fifoAt,
  FP,
  line,
  LOOP_FLOW,
  realRun,
  resumed,
  routed,
  runStarted,
  started,
  succeeded,
  waiting,
  woken,
} from "./helpers.ts"

/** Writes the records `parts` to `r.jsonl` in a fresh folder; returns its path. */
function logOf(...parts: Buffer[]): string {
  const file = path.join(tempDir(), "r.jsonl")
  fs.writeFileSync(file, Buffer.concat(parts))
  return file
}

/** `data` split into its lines, each with its newline. */
function linesOf(data: Buffer): Buffer[] {
  const out: Buffer[] = []
  for (let start = 0; start < data.length;) {
    const end = data.indexOf(0x0a, start) + 1 || data.length
    out.push(data.subarray(start, end))
    start = end
  }
  return out
}

/** A commit by `nodeId` whose line is exactly `size` bytes, its value `{output}` padded with `fill`. */
function commitOfSize(seq: number, nodeId: string, size: number, fill: string): Buffer {
  const bare = committed(seq, nodeId, { output: "" })
  return committed(seq, nodeId, { output: fill.repeat(size - bare.length) })
}

/** What `refresh(file, null)` throws. */
async function refused(file: string): Promise<Error> {
  try {
    await refresh(file, null)
  } catch (error) {
    return error as Error
  }
  throw new Error("refresh read the log")
}

test("the summary has the first records facts and the open nodes", async () => {
  const index = await refresh(chatLog(path.join(tempDir(), "r.jsonl")), null)
  expect([index.fingerprint, index.models]).toEqual([FP, { "chat/reply": "stub" }])
  expect([[...index.open.keys()], index.lastSeq]).toEqual([["chat#2/ask"], 19])
})

test("an unknown envelope field makes the log unreadable", async () => {
  const error = await refused(logOf(runStarted(0), line(1, "node_started", { node_id: "a" }, { trace_id: "t-1" })))
  expect(error).toBeInstanceOf(UnreadableLog)
  expect(error.message).toBe("This log has a line this office can't read (line 2)")
})

test.each([
  [SCHEMA + 1, `This log uses run-log schema ${SCHEMA + 1}, which this office can't read`],
  [SCHEMA - 1, `This log uses run-log schema ${SCHEMA - 1}, which is older than this office supports`],
  ["sk-" + "a".repeat(40), "This log uses a run-log schema this office can't read"],
  [true, "This log uses a run-log schema this office can't read"],
])("an unknown or retired schema stops that log with a message [%s]", async (schema, message) => {
  // An int schema is written as an int; anything else could be any text and is never echoed.
  const raw = typeof schema === "number" ? BigInt(schema) : schema
  const error = await refused(logOf(runStarted(0), line(1, "node_started", { node_id: "a" }, { schema: raw })))
  expect(error).toBeInstanceOf(UnsupportedSchema)
  expect(error.message).toBe(message)
})

test("a line that isnt a record or a seq out of order makes the log unreadable", async () => {
  const message = "This log has a line this office can't read (line 2)"
  for (const second of [Buffer.from("[1, 2]\n"), started(2, "a"), line(1, "node_started", { node_id: "a" }, {
    run_id: "sk-" + "b".repeat(40),
  })]) {
    const error = await refused(logOf(runStarted(0), second))
    expect(error).toBeInstanceOf(UnreadableLog)
    expect(error.message).toBe(message)
  }
})

test("a line over the line cap makes the log unreadable before yian reads it", async () => {
  // Past the cap by a little and by more than a chunk, so the newline falls in the same or a later chunk.
  for (const over of [1024, 3 << 20]) {
    const error = await refused(logOf(runStarted(0), committed(1, "a", { output: "x".repeat(LINE_CAP + over) })))
    expect(error).toBeInstanceOf(UnreadableLog)
    expect(error.message).toBe("This log has a record too large to read (line 2)")
    const file = logOf(runStarted(0), started(1, "a"))
    const index = await refresh(file, null)
    fs.appendFileSync(file, committed(2, "a", { output: "x".repeat(LINE_CAP + over) }))
    const again = await refresh(file, index).catch((caught: Error) => caught)
    expect(again).toBeInstanceOf(UnreadableLog)
    expect((again as Error).message).toBe("This log has a record too large to read (line 3)")
  }
})

test("an unterminated tail over the line cap makes the log unreadable", async () => {
  const file = chatLog(path.join(tempDir(), "r.jsonl"))
  fs.appendFileSync(file, Buffer.alloc(LINE_CAP + 1024, "x"))
  const error = await refused(file)
  expect(error).toBeInstanceOf(UnreadableLog)
  expect(error.message).toBe("This log has a record too large to read (line 21)")
})

test("a torn last line is left for later", async () => {
  const file = chatLog(path.join(tempDir(), "r.jsonl"))
  const whole = fs.readFileSync(file)
  fs.writeFileSync(file, Buffer.concat([whole, started(20, "chat#2/x").subarray(0, -5)]))
  const index = await refresh(file, null)
  expect([index.lastSeq, index.offset]).toEqual([19, whole.length])
})

test("the node table has every attempt with its outcome", async () => {
  const index = await refresh(logOf(
    runStarted(0), started(1, "chat"), expanded(2, "chat"), started(3, "chat#0/route"),
    routed(4, "chat#0/route", "reply"), started(5, "chat#0/reply"), failed(6, "chat#0/reply", "boom ".repeat(100)),
    started(7, "m#0/a"), started(8, "m#1/a"), committed(9, "m#0/a", {}), succeeded(10, "m#0/a", 9),
  ), null)
  expect(index.nodes.map((a) => [a.nodeId, a.status, a.handle, a.endSeq])).toEqual([
    ["chat", "expanded", null, 2], ["chat#0/route", "routed", "reply", 4], ["chat#0/reply", "failed", null, 6],
    ["m#0/a", "succeeded", null, 10], ["m#1/a", "open", null, null],
  ])
  // The error is kept up to ERROR_KEPT; it is cut to ERROR_CHARS only when shown.
  expect(index.nodes[2]!.error).toBe("boom ".repeat(100).slice(0, ERROR_KEPT - 1) + "…")
  expect([...index.open.keys()]).toEqual(["m#1/a"])
})

/** The growth of agent `helper`'s flow call `CALL.callId`, whose scope is `CALL.scope`. */
const CALL = { callId: "helper/call-1", scope: "helper/shout#0" }
function flowCall(seq: number): Buffer {
  return line(seq, "node_expanded", {
    call_id: CALL.callId,
    spawner_id: "helper",
    prune_ids: [],
    topology_digest: "0".repeat(64),
  })
}

test("an agent's flow call grows its scope while the agent stays open, and the agent's own outcome ends it", async () => {
  const index = await refresh(logOf(
    runStarted(0), started(1, "helper"), flowCall(2), started(3, "helper/shout#0/loud"),
    committed(4, "helper/shout#0/loud", {}), succeeded(5, "helper/shout#0/loud", 4),
    committed(6, "helper", {}), succeeded(7, "helper", 6),
  ), null)
  expect(index.nodes.map((a) => [a.nodeId, a.status, a.endSeq])).toEqual([
    ["helper", "succeeded", 7],
    ["helper/shout#0/loud", "succeeded", 5],
  ])
  expect([...index.open.keys()]).toEqual([])
})

test("a node failing inside a flow call ends its scope's open nodes, and the agent and the run go on", async () => {
  const index = await refresh(logOf(
    runStarted(0), started(1, "helper"), flowCall(2), started(3, "helper/shout#0/loud"),
    started(4, "helper/shout#0/quiet"), started(5, "other"), failed(6, "helper/shout#0/loud", "boom", CALL),
    committed(7, "helper", {}), succeeded(8, "helper", 7),
  ), null)
  expect(index.nodes.map((a) => [a.nodeId, a.status, a.endSeq, a.error])).toEqual([
    ["helper", "succeeded", 8, null],
    ["helper/shout#0/loud", "failed", 6, "boom"],
    ["helper/shout#0/quiet", "failed", 6, SCOPE_ENDED],
    ["other", "open", null, null],
  ])
  expect([...index.open.keys()]).toEqual(["other"])
})

test("a flow call that fails naming its agent, as a scope that couldn't grow does, leaves the agent open", async () => {
  const index = await refresh(logOf(
    runStarted(0), started(1, "helper"), failed(2, "helper", "no scope", CALL),
    committed(3, "helper", {}), succeeded(4, "helper", 3),
  ), null)
  expect(index.nodes.map((a) => [a.nodeId, a.status, a.endSeq, a.error])).toEqual([["helper", "succeeded", 4, null]])
})

test("an interrupt ends the interrupted agent's flow call nodes, and the agent goes on", async () => {
  const index = await refresh(logOf(
    runStarted(0), started(1, "helper"), started(2, "helperx"), flowCall(3), started(4, "helper/shout#0/loud"),
    line(5, "interrupted", { inbox: "steers", nodes: ["helper"] }), committed(6, "helper", {}), succeeded(7, "helper", 6),
  ), null)
  expect(index.nodes.map((a) => [a.nodeId, a.status, a.endSeq, a.error])).toEqual([
    ["helper", "succeeded", 7, null],
    ["helperx", "open", null, null],
    ["helper/shout#0/loud", "failed", 5, SCOPE_ENDED],
  ])
})

test("a node error is kept up to error kept its cut marked", async () => {
  const index = await refresh(logOf(runStarted(0), started(1, "a"), failed(2, "a", "x".repeat(5000))), null)
  const error = index.nodes[0]!.error!
  expect([ERROR_KEPT, error.length, error.endsWith("x…")]).toEqual([256, ERROR_KEPT, true])
  // Cut by code points: 257 astral characters keep 255 and the mark.
  const astral = await refresh(logOf(runStarted(0), started(1, "a"), failed(2, "a", "😀".repeat(257))), null)
  expect(astral.nodes[0]!.error).toBe("😀".repeat(255) + "…")
})

test("a resume restarts the open starts and only the latest start is open", async () => {
  const index = await refresh(logOf(
    runStarted(0), started(1, "chat#0/reply"), resumed(2, ["chat#0/reply"]), started(3, "chat#0/reply"),
  ), null)
  expect(index.nodes.map((a) => [a.seq, a.status])).toEqual([[1, "restarted"], [3, "open"]])
  expect(index.dividers).toEqual([[2, ["chat#0/reply"]]])
  expect([...index.open.keys()]).toEqual(["chat#0/reply"])
})

test("a waiting node stays open through a resume and a woken one runs on", async () => {
  const file = path.join(tempDir(), "r.jsonl")
  const records = [runStarted(0), started(1, "a"), started(2, "b"), waiting(3, "a")]
  fs.writeFileSync(file, Buffer.concat(records))
  const index = await refresh(file, null)
  expect([index.nodes[0]!.status, index.open.get("a")]).toEqual(["waiting", index.nodes[0]!])
  fs.appendFileSync(file, resumed(4, ["b"]))
  await refresh(file, index)
  expect(index.nodes.map((a) => a.status)).toEqual(["waiting", "restarted"])
  fs.appendFileSync(file, Buffer.concat([
    started(5, "b"), woken(6, "a"), committed(7, "a", {}), succeeded(8, "a", 7),
  ]))
  await refresh(file, index)
  expect(index.nodes.map((a) => [a.nodeId, a.status])).toEqual([["a", "succeeded"], ["b", "restarted"], ["b", "open"]])
  expect([...index.open.keys()]).toEqual(["b"])
})

test("the node table keeps the newest attempts past its cap", async () => {
  const index = await refresh(chatLog(path.join(tempDir(), "r.jsonl")), null, { nodeCap: 5 })
  expect([index.nodes.length, index.dropped, index.nodes.at(-1)!.nodeId]).toEqual([5, true, "chat#2/ask"])
})

test("an append is read incrementally", async () => {
  const file = chatLog(path.join(tempDir(), "r.jsonl"))
  const index = await refresh(file, null)
  const old = index.offset
  const calls: [boolean, number][] = []
  const seam: ReadOn = (p, i, resumedRead, nodeCap) => {
    calls.push([resumedRead, i.offset])
    return readOn(p, i, resumedRead, nodeCap)
  }
  fs.appendFileSync(file, started(20, "chat#2/late")) // learning appends to a finished log days later
  expect(await refresh(file, index, { readOn: seam })).toBe(index)
  expect([index.lastSeq, calls]).toEqual([20, [[true, old]]])
})

test("a truncation then a same size rewrite rebuilds", async () => {
  const file = chatLog(path.join(tempDir(), "r.jsonl"))
  const index = await refresh(file, null)
  const data = fs.readFileSync(file)
  const last = started(19, "chat#2/ask")
  const other = started(19, "chat#2/asx")
  expect([data.subarray(-last.length).equals(last), last.length]).toEqual([true, other.length])
  fs.writeFileSync(file, Buffer.concat([data.subarray(0, -last.length), other])) // same inode and size
  const again = await refresh(file, index)
  expect(again).not.toBe(index)
  expect([...again.open.keys()]).toEqual(["chat#2/asx"])
})

test("an append that skips a seq rebuilds then says unreadable and a new file rebuilds", async () => {
  const dir = tempDir()
  const file = chatLog(path.join(dir, "r.jsonl"))
  const index = await refresh(file, null)
  fs.appendFileSync(file, started(22, "late")) // 20 and 21 never arrive
  await expect(refresh(file, index)).rejects.toBeInstanceOf(UnreadableLog)
  fs.renameSync(chatLog(path.join(dir, "other.jsonl"), 1), file)
  expect((await refresh(file, index)).lastSeq).toBe(11)
})

test("a large log builds with memory under its largest line plus 32 mib", async () => {
  const file = path.join(tempDir(), "big.jsonl")
  const filler = "w".repeat(1500)
  const fd = fs.openSync(file, "w")
  let size = fs.writeSync(fd, runStarted(0))
  let seq = 1
  while (size < 32 << 20) {
    for (const record of [
      started(seq, `m#${seq}/a`), committed(seq + 1, `m#${seq}/a`, { output: filler }),
      succeeded(seq + 2, `m#${seq}/a`, seq + 1),
    ]) size += fs.writeSync(fd, record)
    seq += 3
  }
  for (const record of [
    started(seq, "huge"), committed(seq + 1, "huge", { output: "h".repeat(2 << 20) }),
    succeeded(seq + 2, "huge", seq + 1),
  ]) fs.writeSync(fd, record)
  fs.closeSync(fd)
  const index = await refresh(file, null) // the node table included
  expect([index.lastSeq, index.open.size, index.nodes.at(-1)!.nodeId]).toEqual([seq + 2, 0, "huge"])
}, 120_000)

test("node pages go newest first with their dividers", async () => {
  const index = await refresh(chatLog(path.join(tempDir(), "r.jsonl"), 3), null)
  const page = nodePage(index, { before: null, limit: 4 })
  expect(page.nodes.map((a) => a.nodeId)).toEqual(["chat#3/ask", "chat#2/reply", "chat#2/route", "chat#2/ask"])
  const older = nodePage(index, { before: page.nextBefore, limit: 100 })
  expect([older.nodes[0]!.nodeId, older.nodes.at(-1)!.nodeId, older.nextBefore]).toEqual(["chat#1/reply", "chat", null])
  // Copies: a refresh can't change a page being sent.
  expect(page.nodes[0]).not.toBe(index.nodes.at(-1)!)
  expect(page.nodes[0]).toEqual(index.nodes.at(-1)!)
})

test("each node page has only the dividers among its attempts", async () => {
  const index = await refresh(logOf(
    runStarted(0), started(1, "a"), resumed(2, ["a"]), started(3, "a"), committed(4, "a", {}), succeeded(5, "a", 4),
    started(6, "b"), resumed(7, ["b"]), started(8, "b"),
  ), null)
  const newest = nodePage(index, { before: null, limit: 2 })
  expect([newest.nodes.map((a) => a.seq), newest.dividers, newest.nextBefore]).toEqual([[8, 6], [[7, ["b"]]], 6])
  const older = nodePage(index, { before: newest.nextBefore, limit: 2 })
  expect([older.nodes.map((a) => a.seq), older.dividers, older.nextBefore]).toEqual([[3, 1], [[2, ["a"]]], null])
})

test("two first requests build once", async () => {
  const file = chatLog(path.join(tempDir(), "r.jsonl"))
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const calls: number[] = []
  const slow: typeof refresh = async (p, index, options) => {
    calls.push(1)
    await gate
    return refresh(p, index, options)
  }
  const reader = new RunLogReader({ refresh: slow })
  const both = Promise.all([reader.index(file), reader.index(file)])
  release()
  const [a, b] = await both
  expect([a === b, calls]).toEqual([true, [1]])
})

test("a log is read whole once then only its appends", async () => {
  const file = chatLog(path.join(tempDir(), "r.jsonl"))
  const fresh: boolean[] = []
  const counted: typeof refresh = (p, index, options) => {
    fresh.push(index === null)
    return refresh(p, index, options)
  }
  const reader = new RunLogReader({ refresh: counted })
  const shown = async () => nodePage(await reader.index(file), { before: null, limit: 10 }).nodes.length
  expect(await shown()).toBeGreaterThan(0) // a run page
  expect(await shown()).toBeGreaterThan(0) // its Timeline
  expect(await shown()).toBeGreaterThan(0) // and its refetch, much later
  expect(fresh.filter(Boolean).length).toBe(1)
})

test("the lru evicts the least recently used logs by bytes", async () => {
  const dir = tempDir()
  const paths = [0, 1, 2].map((n) => chatLog(path.join(dir, `${n}.jsonl`)))
  const reader = new RunLogReader({ budget: 1 }) // every index is over budget: only the one just used stays
  for (const file of paths) await reader.index(file)
  expect(reader.cached()).toEqual([paths[2]!])
})

test("an unreadable log isnt read again until it changes", async () => {
  const file = logOf(runStarted(0), line(1, "node_started", { node_id: "a" }, { schema: BigInt(SCHEMA) + 1n }))
  const calls: number[] = []
  const counted: typeof refresh = (p, index, options) => {
    calls.push(1)
    return refresh(p, index, options)
  }
  const reader = new RunLogReader({ refresh: counted })
  for (let i = 0; i < 2; i++) await expect(reader.index(file)).rejects.toBeInstanceOf(UnsupportedSchema)
  expect(calls).toEqual([1])
  chatLog(file) // replaced: read again
  expect((await reader.index(file)).lastSeq).toBe(19)
  expect(calls).toEqual([1, 1])
})

test("a log rewritten during a read is read again from the start", async () => {
  const dir = tempDir()
  const whole = fs.readFileSync(chatLog(path.join(dir, "whole.jsonl")))
  const file = path.join(dir, "r.jsonl")
  fs.writeFileSync(file, Buffer.concat([runStarted(0), started(2, "a")])) // caught mid-rollback: seq 1 isn't there yet
  let calls = 0
  const seam: ReadOn = async (p, index, resumedRead, nodeCap) => {
    calls += 1
    try {
      return await readOn(p, index, resumedRead, nodeCap)
    } finally {
      if (calls === 1) fs.writeFileSync(file, whole) // the writer finishes while the bad read is under way
    }
  }
  expect((await refresh(file, null, { readOn: seam })).lastSeq).toBe(19)
  expect(calls).toBe(2)
})

test("a log unreadable twice in a row says so", async () => {
  const file = logOf(runStarted(0), started(2, "a"))
  let calls = 0
  const seam: ReadOn = async (p, index, resumedRead, nodeCap) => {
    calls += 1
    try {
      return await readOn(p, index, resumedRead, nodeCap)
    } finally {
      // Still changing, still unreadable. A new size each time: Linux file times tick at the kernel's coarse
      // clock, so a same-size rewrite in one tick looks unchanged.
      fs.writeFileSync(file, Buffer.concat([runStarted(0), started(calls + 2, "a".repeat(calls + 1))]))
    }
  }
  await expect(refresh(file, null, { readOn: seam })).rejects.toBeInstanceOf(UnreadableLog)
  expect(calls).toBe(2)
})

test("the cost counts the ids errors and retried ids it holds", async () => {
  const short = logOf(
    runStarted(0), started(1, "a"), failed(2, "a", "x"), resumed(3, ["b"]), started(4, "c"), routed(5, "c", "r"),
  )
  const long = logOf(
    runStarted(0, { model: "m".repeat(5000) }), started(1, "a".repeat(5000)),
    failed(2, "a".repeat(5000), "x".repeat(5000)), resumed(3, ["b".repeat(3000)]), started(4, "c"),
    routed(5, "c", "r".repeat(5000)),
  )
  const index = await refresh(long, null)
  const grown = cost(index) - cost(await refresh(short, null))
  // The model "stub" grows by 4996; the error and the handle are kept cut to ERROR_KEPT.
  expect(grown).toBe(4999 + ERROR_KEPT - 1 + 2999 + 4996 + ERROR_KEPT - 1)
  expect(index.nodes[1]!.handle).toBe("r".repeat(ERROR_KEPT - 1) + "…")
  const many = logOf(runStarted(0), ...Array.from({ length: 100 }, (_, i) => {
    const n = i + 1
    return started(n, String(n).padStart(4, "0") + "n".repeat(996))
  }))
  expect(cost(await refresh(many, null, { nodeCap: 5 }))).toBeLessThan(100 * 1000) // trimmed attempts no longer count
})

test("an attempt keeps the model its latest start bound, which the cost counts until the attempt is trimmed", async () => {
  const model = "m".repeat(5000)
  const bound = logOf(
    runStarted(0), started(1, "a"), configured(2, "a", "x"), configured(3, "a", model), started(4, "b"),
  )
  const index = await refresh(bound, null)
  expect(index.nodes.map((a) => [a.nodeId, a.model])).toEqual([["a", model], ["b", null]])
  const plain = await refresh(logOf(runStarted(0), started(1, "a"), started(2, "b")), null)
  expect(cost(index) - cost(plain)).toBe(5000)
  // Trimmed, the attempt no longer counts, nor its model.
  const log = logOf(runStarted(0), started(1, "a"), configured(2, "a", model), started(3, "b"))
  const trimmed = await refresh(log, null, { nodeCap: 1 })
  expect(trimmed.nodes.map((a) => a.nodeId)).toEqual(["b"])
  expect(trimmed.held).toBe((await refresh(logOf(runStarted(0), started(1, "b")), null, { nodeCap: 1 })).held)
})

test("the lru keeps at most 128 logs", async () => {
  const dir = tempDir()
  const paths = Array.from({ length: LRU_LOGS + 1 }, (_, n) => chatLog(path.join(dir, `${n}.jsonl`), 0))
  const reader = new RunLogReader()
  for (const file of paths) await reader.index(file)
  expect([LRU_LOGS, reader.cached()]).toEqual([128, paths.slice(1)])
})

test("record pages seek by seq and stop at the count", async () => {
  const file = chatLog(path.join(tempDir(), "r.jsonl"), 30) // seqs 0..243
  const index = await refresh(file, null)
  const page = readEvents(file, index, { after: 99, limit: 10 })
  const seqs = Array.from({ length: 10 }, (_, i) => 100 + i)
  expect([page.events.map((e) => e.seq), page.next_after, page.cut]).toEqual([seqs, 109, false])
  const last = readEvents(file, index, { after: 240, limit: 10 })
  expect([last.events.map((e) => e.seq), last.next_after]).toEqual([[241, 242, 243], null])
  // An after that isn't a seq reads from the first record; a fractional limit is floored.
  const odd = readEvents(file, index, { after: 0.5, limit: 2.7 })
  expect([odd.events.map((e) => e.seq), odd.next_after]).toEqual([[0, 1], 1])
})

test("a page stops after its scan budget", async () => {
  const stubs = Array.from({ length: 4 }, (_, i) => commitOfSize(i + 1, `s${i + 1}`, BIG_LINE + 10, "s"))
  const file = logOf(runStarted(0), ...stubs, started(5, "next"))
  const index = await refresh(file, null)
  const page = readEvents(file, index, { after: 0, limit: 500, pageScan: 2 * BIG_LINE })
  expect([PAGE_SCAN, page.events.map((e) => e.size), page.next_after, page.cut]).toEqual([
    64 << 20, [BIG_LINE + 10, BIG_LINE + 10], 2, true,
  ])
  const rest = readEvents(file, index, { after: 4, limit: 500, pageScan: 2 * BIG_LINE })
  expect([rest.events.map((e) => e.seq), rest.next_after, rest.cut]).toEqual([[5], null, false])
}, 60_000)

test("a sparse entry marks every few mib of records", async () => {
  const head = runStarted(0)
  const commits = Array.from({ length: 7 }, (_, i) => commitOfSize(i + 1, `c${i + 1}`, 3 << 20, "c"))
  const file = logOf(head, ...commits)
  const index = await refresh(file, null)
  // Commit k starts at head + (k - 1) * 3 MiB: commits 4 and 7 are the first 8 MiB or more past the last entry.
  expect([SPARSE_BYTES, index.sparse]).toEqual([
    8 << 20, [[0, 0], [4, head.length + (9 << 20)], [7, head.length + (18 << 20)]],
  ])
  expect(readEvent(file, index, 6)!.node_id).toBe("c6")
}, 60_000)

test("long strings are cut and the page stops at its bytes", async () => {
  const commits = Array.from({ length: 100 }, (_, i) => committed(i + 1, `n${i + 1}`, { output: "x".repeat(10_000) }))
  const file = logOf(runStarted(0), ...commits)
  const page = readEvents(file, await refresh(file, null), { after: 0, limit: 500 })
  const first = page.events[0]!
  expect([first.cut, first.node_id]).toEqual([["/value/output"], "n1"])
  expect((first.payload!.value as { output: string }).output).toBe("x".repeat(FIELD_CHARS) + "…")
  expect([page.cut, page.events.length < 100, page.next_after]).toEqual([true, true, page.events.at(-1)!.seq])
  expect(Buffer.byteLength(JSON.stringify(page.events))).toBeLessThanOrEqual(PAGE_BYTES)
})

test("a line over 2 mib is a stub with its kind seq and size", async () => {
  const huge = committed(1, "big", { output: "y".repeat(BIG_LINE + 10) })
  const file = logOf(runStarted(0), huge, started(2, "next"))
  const page = readEvents(file, await refresh(file, null), { after: 0, limit: 10 })
  expect(page.events[0]).toEqual({ seq: 1, kind: "pool_commit", node_id: "big", size: huge.length })
  expect(page.events[1]!.seq).toBe(2)
})

test("one record by seq is whole and is capped", async () => {
  const file = logOf(
    runStarted(0), started(1, "a"), committed(2, "a", { output: "z".repeat(9000) }),
    committed(3, "a", { output: "w".repeat(EVENT_BYTES) }),
  )
  const index = await refresh(file, null)
  const event = readEvent(file, index, 2)!
  expect([event.payload!.value, event.cut]).toEqual([{ output: "z".repeat(9000) }, []])
  const big = readEvent(file, index, 3)!
  expect([big.cut, big.payload!.value]).toEqual([["/value/output"], { output: "w".repeat(FIELD_CHARS) + "…" }])
  expect(readEvent(file, index, 7)).toBeNull()
  expect([readEvent(file, index, 1.5), readEvent(file, index, -1)]).toEqual([null, null])
})

test("a file changed under a page stops it there", async () => {
  const file = chatLog(path.join(tempDir(), "r.jsonl"), 1)
  const index = await refresh(file, null)
  const data = linesOf(fs.readFileSync(file))
  // Line 4 is no longer seq 4.
  fs.writeFileSync(file, Buffer.concat([...data.slice(0, 4), started(9, "rewritten"), ...data.slice(5)]))
  const page = readEvents(file, index, { after: null, limit: 100 })
  expect([page.events.map((e) => e.seq), page.next_after]).toEqual([[0, 1, 2, 3], 3])
})

test("a live record line maps as a page shows it", async () => {
  const file = logOf(
    runStarted(0), started(1, "a"), committed(2, "a", { output: "x".repeat(10_000) }),
    committed(3, "a", 2n ** 60n, "int"),
  )
  const page = readEvents(file, await refresh(file, null), { after: null, limit: 10 })
  const data = linesOf(fs.readFileSync(file))
  expect(data.map((bytes, seq) => lineEvent(bytes, seq))).toEqual(page.events)
  // The same cut strings and decoded values, with or without the newline.
  expect([page.events[2]!.cut, page.events[3]!.payload!.value]).toEqual([["/value/output"], "1152921504606846976"])
  expect(lineEvent(data[2]!.subarray(0, -1), 2)).toEqual(page.events[2]!)
})

test("a line over the page cap maps to a stub with its size", async () => {
  const huge = committed(1, "big", { output: "y".repeat(BIG_LINE + 10) })
  const edge = commitOfSize(2, "edge", BIG_LINE + 1, "e")
  const file = logOf(runStarted(0), huge, edge, started(3, "next"))
  const page = readEvents(file, await refresh(file, null), { after: 0, limit: 10 })
  expect(lineEvent(huge, 1)).toEqual({ seq: 1, kind: "pool_commit", node_id: "big", size: huge.length })
  expect([...logEvents(file, 1, null)]).toEqual(page.events)
  // A line given without its newline is sized with it, as pages size it: just over the cap is a stub too.
  expect(page.events[1]).toEqual({ seq: 2, kind: "pool_commit", node_id: "edge", size: BIG_LINE + 1 })
  expect([lineEvent(huge.subarray(0, -1), 1), lineEvent(edge.subarray(0, -1), 2)]).toEqual(page.events.slice(0, 2))
})

test("a stub whose line is no longer its seq ends the page", async () => {
  const huge = committed(1, "big", { output: "y".repeat(BIG_LINE + 10) })
  const file = logOf(runStarted(0), huge, started(2, "next"))
  const index = await refresh(file, null)
  // Caught after a rollback and a new append: line 1 now holds seq 5, as long as the line it replaced.
  const moved = committed(5, "big", { output: "y".repeat(BIG_LINE + 10) })
  expect(moved.length).toBe(huge.length)
  fs.writeFileSync(file, Buffer.concat([runStarted(0), moved, started(2, "next")]))
  expect(readEvents(file, index, { after: 0, limit: 10 })).toEqual({ events: [], next_after: 0, cut: false })
  expect([...logEvents(file, 1, null, index)]).toEqual([null])
  expect(lineEvent(moved, 1)).toBeNull()
  expect(lineEvent(huge, 1)).toEqual({ seq: 1, kind: "pool_commit", node_id: "big", size: huge.length })
})

test("a stub carries the node its payload names", async () => {
  const fill = "y".repeat(BIG_LINE)
  const cases: [Buffer, string | null][] = [
    [committed(1, "plain", { output: fill }), "plain"],
    // An earlier string holding what looks like a key is read past as one string.
    [line(2, "pool_commit", { key: 'x","node_id":"fake', kind: "str", node_id: "real", value: fill }), "real"],
    [committed(3, 'a"b\\c', { output: fill }), 'a"b\\c'],
    [committed(4, "世界🚀", { output: fill }), "世界🚀"],
    // The failure comes first, and a container is never entered: its node id isn't taken for the payload's.
    [failed(5, "inner", fill), null],
    // Cut off by the first 256 bytes.
    [committed(6, "n".repeat(300), { output: fill }), null],
  ]
  const file = logOf(runStarted(0), ...cases.map(([bytes]) => bytes))
  const page = readEvents(file, await refresh(file, null), { after: 0, limit: 10 })
  expect(page.events.map((e) => [e.size, e.node_id])).toEqual(cases.map(([bytes, id]) => [bytes.length, id]))
  expect(cases.map(([bytes], i) => lineEvent(bytes, i + 1))).toEqual(page.events)
  expect([...logEvents(file, 1, null)]).toEqual(page.events)
  // A spawner's id when only scalars come first, as `nodeOf` reads it; an id inside an earlier container is skipped.
  const spawner = line(7, "node_expanded", { digest: "d", spawner_id: "spawner", topology: fill })
  const nested = line(8, "pool_commit", { from: { node_id: "inner" }, node_id: "outer", value: fill })
  expect([lineEvent(spawner, 7)?.node_id, lineEvent(nested, 8)?.node_id]).toEqual(["spawner", null])
}, 60_000)

test("one huge record whose line is no longer its seq is null", async () => {
  const over = commitOfSize(1, "big", HUGE_LINE + 1, "b")
  const file = logOf(runStarted(0), over, started(2, "next"))
  const index = await refresh(file, null)
  expect(readEvent(file, index, 1)).toEqual({ seq: 1, kind: "pool_commit", node_id: "big", size: HUGE_LINE + 1 })
  fs.writeFileSync(file, Buffer.concat([runStarted(0), commitOfSize(7, "big", HUGE_LINE + 1, "b"), started(2, "next")]))
  expect(readEvent(file, index, 1)).toBeNull()
}, 60_000)

test("a line that is not its seq maps to null", () => {
  expect(lineEvent(started(5, "a"), 4)).toBeNull()
  expect(lineEvent(Buffer.from("not json\n"), 0)).toBeNull()
  expect(lineEvent(Buffer.from([0xff, 0x0a]), 0)).toBeNull()
})

test("log events read records from a seq through a seq", async () => {
  const file = chatLog(path.join(tempDir(), "r.jsonl"), 1) // seqs 0..11
  const events = readEvents(file, await refresh(file, null), { after: null, limit: 100 }).events
  fs.appendFileSync(file, '{"torn')
  expect([...logEvents(file, 3, 5)]).toEqual(events.slice(3, 6))
  expect([...logEvents(file, 0, null)]).toEqual(events)
  // The incomplete tail line is not read.
  expect([...logEvents(file, 9, null)].map((e) => e?.seq)).toEqual([9, 10, 11])
  expect([[...logEvents(file, 12, null)], [...logEvents(file, 3, 2)]]).toEqual([[], []])
})

test("log events yield null at a line that is not its seq and stop", () => {
  const file = chatLog(path.join(tempDir(), "r.jsonl"), 1)
  const data = linesOf(fs.readFileSync(file))
  // Line 4 is no longer seq 4.
  fs.writeFileSync(file, Buffer.concat([...data.slice(0, 4), started(9, "rewritten"), ...data.slice(5)]))
  expect([...logEvents(file, 2, null)].map((e) => e?.seq ?? null)).toEqual([2, 3, null])
})

test("log events start from an index at the seq asked for", async () => {
  const file = chatLog(path.join(tempDir(), "r.jsonl"), 30) // seqs 0..243
  const index = await new RunLogReader().index(file)
  const [base, start] = index.sparse.findLast(([seq]) => seq <= 200)!
  expect([SPARSE_EVERY, base]).toEqual([64, 192])
  const read = spyOn(fs, "readSync")
  onTestFinished(() => read.mockRestore())
  // The position readSync was first called at (its fifth argument).
  const first = () => (read.mock.calls[0] as unknown[])[4]
  const plain = [...logEvents(file, 200, null)]
  expect(first()).toBe(0)
  read.mockClear()
  expect([...logEvents(file, 200, null, index)]).toEqual(plain)
  expect(first()).toBe(start)
  expect([...logEvents(file, 200, 201, index)].map((e) => e?.seq)).toEqual([200, 201])
  // A file shorter than the index read was rewritten: its records can't be trusted.
  fs.writeFileSync(file, fs.readFileSync(file).subarray(0, start - 10))
  expect([...logEvents(file, 200, null, index)]).toEqual([null])
})

test("log events ignore an index of a replaced file", async () => {
  const file = chatLog(path.join(tempDir(), "r.jsonl"), 30)
  const index = await refresh(file, null)
  const [base, start] = index.sparse.findLast(([seq]) => seq <= 200)!
  // A new inode whose line over BIG_LINE spans the old sparse entry: read from it, its tail would be a stub of seq 192.
  const big = commitOfSize(1, "big", 2 * BIG_LINE, "b")
  expect(start).toBeLessThan(BIG_LINE)
  fs.writeFileSync(`${file}.new`, Buffer.concat([runStarted(0), big, started(2, "after")]))
  fs.renameSync(`${file}.new`, file)
  for (const from of [1, base]) expect([...logEvents(file, from, null, index)]).toEqual([...logEvents(file, from, null)])
  expect([...logEvents(file, 1, null, index)].map((e) => e?.seq)).toEqual([1, 2])
}, 60_000)

test("checked log events end with null at a line the index hasn't read", async () => {
  const file = logOf(runStarted(0), started(1, "a"), committed(2, "a", {}), succeeded(3, "a", 2), started(4, "b"))
  const index = await refresh(file, null)
  fs.appendFileSync(file, committed(5, "b", {}))
  const read = [...logEvents(file, 0, null)]
  expect(read.map((e) => e?.seq)).toEqual([0, 1, 2, 3, 4, 5])
  expect([...logEvents(file, 0, null, index, true)]).toEqual([...read.slice(0, 5), null])
  expect([...logEvents(file, 2, 4, index, true)]).toEqual(read.slice(2, 5))
})

test("checked log events refuse an index of another file", async () => {
  const file = chatLog(path.join(tempDir(), "r.jsonl"), 1)
  const index = await refresh(file, null)
  fs.copyFileSync(file, `${file}.new`)
  fs.renameSync(`${file}.new`, file)
  expect([...logEvents(file, 0, null, index, true)]).toEqual([null])
  expect([...logEvents(file, 0, null, null, true)]).toEqual([null])
})

/** Each read of the log at `file` the office makes itself, by name; `index` is an index of some log, for the reads that
 *  take one. */
function officeReads(file: string, index: Index): [string, () => unknown][] {
  return [
    ["refresh", () => refresh(file, null)],
    ["refresh an index", () => refresh(file, index)],
    ["readEvents", () => readEvents(file, index, { after: null, limit: 10 })],
    ["readEvent", () => readEvent(file, index, 1)],
    ["logEvents", () => [...logEvents(file, 0, null)]],
    ["logStream", () => logStream(file)],
  ]
}

/** What `read` threw or rejected with, by its code or else its name (null when it didn't throw), and how long it took
 *  in milliseconds. */
async function refusal(name: string, read: () => unknown): Promise<[string, string | null, number]> {
  const start = performance.now()
  try {
    await read()
  } catch (error) {
    return [name, (error as NodeJS.ErrnoException).code ?? (error as Error).name, performance.now() - start]
  }
  return [name, null, performance.now() - start]
}

/** `refusal` of each of `reads`, its time only checked to be under a second. */
async function refusals(reads: [string, () => unknown][]): Promise<[string, string | null, boolean][]> {
  const out: [string, string | null, boolean][] = []
  for (const [name, read] of reads) {
    const [, error, ms] = await refusal(name, read)
    out.push([name, error, ms < 1000])
  }
  return out
}

test("a log that is a symlink isn't read", async () => {
  const dir = tempDir()
  const outside = chatLog(path.join(dir, "outside.jsonl"), 1)
  const index = await refresh(outside, null)
  const file = path.join(dir, "r.jsonl")
  fs.symlinkSync(outside, file)
  const reads = officeReads(file, index)
  expect(await refusals(reads)).toEqual(reads.map(([name]) => [name, "NotALog", true]))
  // A dangling one is a log that doesn't exist to refresh's stat, and still isn't opened by the reads.
  fs.rmSync(outside)
  expect((await refusals(reads)).map(([name, error]) => [name, error])).toEqual([
    ["refresh", "ENOENT"],
    ["refresh an index", "ENOENT"],
    ...reads.slice(2).map(([name]) => [name, "NotALog"]),
  ])
})

test("a log swapped for a symlink after it was indexed isn't read", async () => {
  const dir = tempDir()
  const file = chatLog(path.join(dir, "r.jsonl"), 1)
  const index = await refresh(file, null)
  // The same file, moved and linked back: the index still matches what the link leads to.
  fs.renameSync(file, path.join(dir, "moved.jsonl"))
  fs.symlinkSync(path.join(dir, "moved.jsonl"), file)
  const reads = officeReads(file, index)
  expect(await refusals(reads)).toEqual(reads.map(([name]) => [name, "NotALog", true]))
})

test("a log that is a fifo is refused at once", async () => {
  const dir = tempDir()
  const index = await refresh(chatLog(path.join(dir, "real.jsonl"), 1), null)
  const file = path.join(dir, "r.jsonl")
  fifoAt(file)
  const reads = officeReads(file, index)
  expect(await refusals(reads)).toEqual(reads.map(([name]) => [name, "NotALog", true]))
}, 15_000)

test("a log that is a unix socket is refused", async () => {
  const file = path.join(shortDir(), "r.sock")
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(file, resolve))
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const index = await refresh(chatLog(path.join(tempDir(), "real.jsonl"), 1), null)
  const reads = officeReads(file, index)
  expect(await refusals(reads)).toEqual(reads.map(([name]) => [name, "NotALog", true]))
})

test("a symlinked log isn't kept as unreadable", async () => {
  const dir = tempDir()
  const outside = chatLog(path.join(dir, "outside.jsonl"), 1)
  const file = path.join(dir, "r.jsonl")
  fs.symlinkSync(outside, file)
  const reader = new RunLogReader()
  const refused = await reader.index(file).catch((error: unknown) => error)
  expect([refused instanceof NotALog, (refused as Error).message]).toEqual([true, "The run log isn't a regular file"])
  expect(reader.cached()).toEqual([])
  fs.rmSync(file)
  chatLog(file, 1)
  expect((await reader.index(file)).lastSeq).toBe(11)
})

test("the download is every complete line as stored", async () => {
  const file = logOf(runStarted(0), started(1, "a"), committed(2, "a", { output: "d".repeat(3 << 20) }))
  const whole = fs.readFileSync(file)
  fs.appendFileSync(file, '{"torn')
  const stream = await logStream(file)
  fs.unlinkSync(file) // opened when called, so a log removed before it streams still streams whole
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk as Buffer)
  expect(Buffer.concat(chunks).equals(whole)).toBe(true)
  expect([chunks.length > 1, chunks.every((chunk) => chunk.length <= CHUNK)]).toEqual([true, true])
  let code: unknown
  try {
    await logStream(file)
  } catch (error) {
    code = (error as NodeJS.ErrnoException).code
  }
  expect(code).toBe("ENOENT")
  fs.writeFileSync(file, '{"torn')
  const torn: unknown[] = []
  for await (const chunk of await logStream(file)) torn.push(chunk)
  expect(torn).toEqual([])
})

test("one record is capped in bytes and a payload still too large is a size stub", async () => {
  const wide = committed(1, "wide", { output: "ü".repeat(1 << 20) }) // 1 Mi characters, 2 MiB of UTF-8
  const keys = Array.from({ length: 1500 }, (_, i) => [`k${i}`, "s".repeat(3000)])
  const many = committed(2, "many", Object.fromEntries(keys)) // every string under FIELD_CHARS
  const file = logOf(runStarted(0), wide, many)
  const index = await refresh(file, null)
  expect(readEvent(file, index, 1)!.cut).toEqual(["/value/output"])
  const stub = readEvent(file, index, 2)!
  expect(stub).toEqual({ seq: 2, kind: "pool_commit", node_id: "many", size: many.length })
  expect(Buffer.byteLength(JSON.stringify(stub))).toBeLessThanOrEqual(EVENT_BYTES)
})

test("one record over huge line is a size stub never parsed", async () => {
  const exact = commitOfSize(1, "big", HUGE_LINE, "b")
  const over = commitOfSize(2, "big", HUGE_LINE + 1, "b")
  const head = runStarted(0)
  const file = logOf(head, exact, over, started(3, "next"))
  const index = await refresh(file, null)
  const whole = readEvent(file, index, 1)! // at the size: still read whole, its string cut to fit EVENT_BYTES
  expect([whole.size, whole.cut]).toEqual([undefined, ["/value/output"]])
  // A quote in the middle of a value ends its string early: a line that is parsed no longer reads as a record.
  const fd = fs.openSync(file, "r+")
  fs.writeSync(fd, '"', head.length + (exact.length >> 1))
  fs.writeSync(fd, '"', head.length + exact.length + (over.length >> 1))
  fs.closeSync(fd)
  expect(readEvent(file, index, 1)).toBeNull()
  expect(readEvent(file, index, 2)).toEqual({ seq: 2, kind: "pool_commit", node_id: "big", size: HUGE_LINE + 1 })
  expect(readEvent(file, index, 4)).toBeNull()
}, 60_000)

test("one huge record is read without holding its line", async () => {
  const huge = committed(1, "huge", { output: "h".repeat(HUGE_LINE + (4 << 20)) })
  const file = logOf(runStarted(0), huge, started(2, "next"))
  const index = await refresh(file, null)
  expect(readEvent(file, index, 1)).toEqual({ seq: 1, kind: "pool_commit", node_id: "huge", size: huge.length })
  expect(readEvent(file, index, 2)!.node_id).toBe("next") // past the huge line, skipped without holding it
}, 60_000)

test("a record written as utf8 reads back on pages and by seq", async () => {
  const file = logOf(
    runStarted(0), started(1, "世界🚀"), committed(2, "世界🚀", { output: "é".repeat(10) }),
    succeeded(3, "世界🚀", 2),
  )
  expect(fs.readFileSync(file).includes(Buffer.from("世界🚀"))).toBe(true) // as yian writes it, not \u escapes
  const index = await refresh(file, null)
  const page = readEvents(file, index, { after: 0, limit: 10 })
  expect([page.events.map((e) => e.node_id), index.open.size]).toEqual([["世界🚀", "世界🚀", "世界🚀"], 0])
  expect(readEvent(file, index, 2)!.payload!.value).toEqual({ output: "é".repeat(10) })
})

test("a commit value shows in its display form", async () => {
  const ref = { uri: "file:///tmp/a.txt", mime: "text/plain", name: "a.txt" }
  const file = logOf(
    runStarted(0), started(1, "a"), committed(2, "a", 2n ** 60n, "int"), committed(3, "a", 5n, "int"),
    committed(4, "a", 1.5, "float"), committed(5, "a", Infinity, "float"), committed(6, "a", -Infinity, "float"),
    committed(7, "a", { inbox: "messages" }, "inbox"), committed(8, "a", ref, "file"), committed(9, "a", 123n, "int"),
  )
  const index = await refresh(file, null)
  // A wire fromWire refuses can't be indexed (yian's reader refuses it too); it reaches a page only as a line
  // rewritten since, here one of the same length.
  const refused = committed(9, "a", "x", "int")
  const data = fs.readFileSync(file)
  expect(refused.length).toBe(committed(9, "a", 123n, "int").length)
  fs.writeFileSync(file, Buffer.concat([data.subarray(0, data.length - refused.length), refused]))
  const values = readEvents(file, index, { after: 1, limit: 10 }).events.map((e) => e.payload!.value)
  expect(values).toEqual(["1152921504606846976", 5, 1.5, "Infinity", "-Infinity", "messages", ref, "x"])
  expect(readEvent(file, index, 2)!.payload!.value).toBe("1152921504606846976")
  expect(readEvent(file, index, 8)!.payload!.value).toEqual(ref)
  expect(readEvent(file, index, 1)!.payload).toEqual({ node_id: "a" })
})

test("a deeply nested payload is cut at its depth", async () => {
  let deep: unknown = "end"
  for (let i = 0; i < 10_000; i++) deep = [deep]
  let keyed: unknown = "end"
  for (let i = 0; i < 10_000; i++) keyed = { "a/~b": keyed }
  const file = logOf(
    runStarted(0), started(1, "a"), committed(2, "a", deep, "list[Any]"), committed(3, "a", keyed, "object"),
  )
  const index = await refresh(file, null)
  const page = readEvents(file, index, { after: 1, limit: 10 }).events
  const cases: [number, string, (at: unknown) => unknown][] = [
    [0, "/0", (at) => (at as unknown[])[0]],
    [1, "/a~1~0b", (at) => (at as Record<string, unknown>)["a/~b"]],
  ]
  for (const [n, segment, step] of cases) {
    const pointer = "/value" + segment.repeat(DEPTH_CAP - 1)
    for (const event of [page[n]!, readEvent(file, index, 2 + n)!]) {
      expect([DEPTH_CAP, event.cut]).toEqual([128, [pointer]])
      let at = event.payload!.value
      for (let depth = 1; depth < DEPTH_CAP; depth++) at = step(at)
      expect(at).toBe("…")
    }
  }
})

/** `inner` under `levels` nested objects, each keyed by a distinct `length`-character key. */
function underKeys(inner: unknown, levels: number, length: number): unknown {
  let value = inner
  for (let i = 0; i < levels; i++) value = { [String(i).padStart(4, "0") + "k".repeat(length - 4)]: value }
  return value
}

test("a payload whose cuts would name too much is a size stub", async () => {
  // Each pointer to an empty array at depth 128 is about 50 K characters: two pass CUT_CHARS.
  const fan = underKeys(Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`a${i}`, []])), 126, 400)
  // Each pointer to a cut string is about 10 K characters; on a page every string is cut, by seq only once the
  // record is over EVENT_BYTES.
  const strings = (count: number) =>
    underKeys(Array.from({ length: count }, () => "s".repeat(FIELD_CHARS + 1)), 10, 1000)
  const records = [
    committed(1, "fan", fan), committed(2, "few", strings(20)), committed(3, "many", strings(600)),
  ]
  expect([records[1]!.length < BIG_LINE, records[2]!.length > EVENT_BYTES, CUT_CHARS]).toEqual([true, true, 64 << 10])
  const file = logOf(runStarted(0), ...records)
  const index = await refresh(file, null)
  const page = readEvents(file, index, { after: 0, limit: 10 })
  expect(page.events.slice(0, 2)).toEqual([
    { seq: 1, kind: "pool_commit", node_id: "fan", size: records[0]!.length },
    { seq: 2, kind: "pool_commit", node_id: "few", size: records[1]!.length },
  ])
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024)
  for (const seq of [1, 3]) {
    const size = records[seq - 1]!.length
    expect(readEvent(file, index, seq)).toEqual({ seq, kind: "pool_commit", node_id: seq === 1 ? "fan" : "many", size })
  }
})

/** The first commit on `log`'s page that names its value by `from`, for node `nodeId`. */
async function derivedOf(log: string, nodeId: string) {
  const index = await refresh(log, null)
  const event = readEvents(log, index, { after: null, limit: 500 }).events.find(
    (e) => e.kind === "pool_commit" && e.node_id === nodeId && e.payload?.from !== undefined,
  )!
  return { index, event }
}

const NO_ENV = () => undefined

test("a derived commit shows its value when rebuilt", async () => {
  const { log, codeRoot } = await realRun(tempDir(), LOOP_FLOW)
  const { index, event } = await derivedOf(log, "l#0/__end__")
  expect([event.payload!.key, event.payload!.value, isDerived(event)]).toEqual(["l#0/__end__", undefined, true])
  const opened = await rebuiltEvent(log, event.seq, { env: NO_ENV, codeRoot }, FOLD_BYTES)
  expect(opened).toEqual({ ...event, payload: { ...event.payload, kind: "object", value: { n: 1 } } })
  expect(readEvent(log, index, event.seq)).toEqual(event)
  // The loop's end commits under the loop's own key.
  const end = await derivedOf(log, "l~2")
  const loopEnd = await rebuiltEvent(log, end.event.seq, { env: NO_ENV, codeRoot }, FOLD_BYTES)
  expect([loopEnd!.payload!.key, loopEnd!.payload!.value]).toEqual(["l", { n: 2 }])
  // A record that holds its value is as written; one past the log is none.
  const started = readEvent(log, index, 1)!
  expect([isDerived(started), await rebuiltEvent(log, 1, { env: NO_ENV, codeRoot }, FOLD_BYTES)]).toEqual([false, started])
  expect(await rebuiltEvent(log, 10_000, { env: NO_ENV, codeRoot }, FOLD_BYTES)).toBeNull()
})

test("a log over the cap shows no derived value", async () => {
  const { log, codeRoot } = await realRun(tempDir(), LOOP_FLOW)
  const { event } = await derivedOf(log, "l#0/__end__")
  expect(await rebuiltEvent(log, event.seq, { env: NO_ENV, codeRoot }, 1)).toEqual(event)
})

test("a code reference outside the code root shows no derived value and no kinds", async () => {
  const { log, codeRoot } = await realRun(tempDir(), CODED_LOOP_FLOW, { "helpers.ts": CODED_LOOP_HELPERS })
  const { index, event } = await derivedOf(log, "l#0/__end__")
  const reader = new RunLogReader()
  const outside = { env: NO_ENV, codeRoot: tempDir() }
  expect(await rebuiltEvent(log, event.seq, outside, FOLD_BYTES)).toEqual(event)
  expect(await recordedKinds(log, outside)).toBeNull()
  const inside = { env: NO_ENV, codeRoot }
  expect((await rebuiltEvent(log, event.seq, inside, FOLD_BYTES))!.payload!.value).toEqual({ n: 1 })
  expect(kindOf(await reader.kinds(log, index, inside), "l#0/prep")).toBe("code")
})

test("a real log is in the schema this office reads and starts with the fields the test logs write", async () => {
  const { log } = await realRun(tempDir(), LOOP_FLOW)
  const first = fs.readFileSync(log, "utf8").split("\n")[0]!
  expect(first).toContain(`"schema":${SCHEMA},`)
  const fields = (text: string) => Object.keys(JSON.parse(text).payload).sort()
  expect(fields(runStarted(0).toString())).toEqual(fields(first))
})

test("values over one detail's bytes are cut, then the largest replaced by their size, each measured once", () => {
  const row = (name: string, value: unknown) => ({ name, seq: 1, type: null, value, missing: null, size: null, cut: [] })
  // Lists of short strings: cutting them at FIELD_CHARS can't bring them under.
  const list = (n: number) => Array.from({ length: n }, () => "abc")
  const values = [row("a", list(200_000)), row("b", list(240_000)), row("c", list(160_000)), row("d", "small")]
  const fitted = fitValues(values)
  expect(fitted.map((v) => [v.name, v.missing ?? null])).toEqual([
    ["a", TOO_LARGE], ["b", TOO_LARGE], ["c", null], ["d", null],
  ])
  expect(fitted[1]!.size).toBe(Buffer.byteLength(JSON.stringify(list(240_000))))
  expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(EVENT_BYTES)
  // Under the budget they are as they were.
  expect(fitValues([row("d", "small")])).toEqual([row("d", "small")])
  const stringify = spyOn(JSON, "stringify")
  fitValues(Array.from({ length: 2_000 }, (_, i) => row(`v${i}`, "x".repeat(2_000))))
  // Each value is measured a bounded number of times, not once per value replaced.
  expect(stringify.mock.calls.length).toBeLessThan(4 * 2_000 + 10)
  stringify.mockRestore()
})
