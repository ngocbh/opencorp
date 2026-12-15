/** Usage and worker rows (office bookkeeping, no events). */
import { expect, test } from "bun:test"
import { openStore, recordEvents } from "./helpers.ts"

test("usage rows and total", () => {
  const store = openStore()
  const events = recordEvents(store)
  const a = store.recordUsage({ sessionId: "s1", runId: "r1", model: "m", usd: 0.25 })
  store.recordUsage({ sessionId: "s1", runId: "r1", model: "m", usd: 0.5 })
  store.recordUsage({ sessionId: "s2", runId: "r2", model: "m", usd: 9 })
  expect(store.listUsage("s1")[0]).toEqual(a)
  expect(store.listUsage("s1")).toHaveLength(2)
  expect(store.sessionUsageUsd("s1")).toBe(0.75)
  expect(store.sessionUsageUsd("none")).toBe(0)
  expect(events).toEqual([])
})

test("an unpriced call is kept as one, and a session is unpriced in all its calls, some or none", () => {
  const store = openStore()
  expect(store.sessionUnpriced("s1")).toBe("none")
  const call = store.recordUsage({ sessionId: "s1", runId: "r1", model: "mystery", usd: 0, unpriced: true })
  expect(call.unpriced).toBe(true)
  expect(store.listUsage("s1")).toEqual([call])
  expect(store.sessionUnpriced("s1")).toBe("all")
  store.recordUsage({ sessionId: "s1", runId: "r1", model: "m", usd: 0.5 })
  expect(store.listUsage("s1").map((u) => u.unpriced)).toEqual([true, false])
  expect(store.sessionUnpriced("s1")).toBe("some")
  expect(store.sessionUnpriced("s2")).toBe("none")
  store.recordUsage({ sessionId: "s2", runId: "r2", model: "m", usd: 0.5 })
  expect(store.sessionUnpriced("s2")).toBe("none")
})

test("a usage row keeps the id of the connection its call ran on; none when it named none", () => {
  const store = openStore()
  const on = store.recordUsage({ sessionId: "s1", runId: "r1", model: "m", usd: 0.5, connectionId: "c-1" })
  const off = store.recordUsage({ sessionId: "s1", runId: "r1", model: "m", usd: 0, unpriced: true })
  expect([on.connectionId, off.connectionId]).toEqual(["c-1", null])
  expect(store.listUsage("s1")).toEqual([on, off])
})

test("worker rows", () => {
  const store = openStore()
  store.recordWorker("s1", { pid: 100, pgid: 100, startTime: 1.5 })
  store.recordWorker("s2", { pid: 200, pgid: 200, startTime: 2.5 })
  store.recordWorker("s1", { pid: 101, pgid: 101, startTime: 3.5 })
  expect(store.listWorkers().map((w) => [w.key, w.pid, w.startTime])).toEqual([
    ["s1", 101, 3.5],
    ["s2", 200, 2.5],
  ])
  store.removeWorker("s1")
  store.removeWorker("s1")
  expect(store.listWorkers().map((w) => w.key)).toEqual(["s2"])
  // Another process's record under the same key stays.
  store.removeWorker("s2", 999)
  expect(store.listWorkers().map((w) => w.key)).toEqual(["s2"])
  store.removeWorker("s2", 200)
  expect(store.listWorkers()).toEqual([])
})
