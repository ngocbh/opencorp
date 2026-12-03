import { expect, test } from "bun:test"
import type { Message, Session } from "@opencorp/protocol"
import { escFence, statusLabel } from "../src/turn"

const sess = (over: Partial<Session>) => ({ id: "S", status: "waiting", waiting_on: ["ann"], ...over }) as Session

test("statusLabel names who a waiting session waits on, and says when its cost cap holds it", () => {
  expect(statusLabel(sess({ status: "idle", waiting_on: [] }))).toBe("idle")
  expect(statusLabel(sess({ waiting_on: ["ann", "lead"] }))).toBe("waiting on @ann, @lead")
  expect(statusLabel(sess({ waiting_on: ["lead"], capped: true }))).toBe("cost cap reached, waiting on @lead")
  expect(statusLabel(sess({ waiting_on: ["ann", "lead"], capped: true }))).toBe("cost cap reached, waiting on @ann, @lead")
  expect(statusLabel(sess({ waiting_on: [] }))).toBe("waiting")
  expect(statusLabel(sess({ status: "busy", capped: true }))).toBe("busy")
  expect(statusLabel(sess({ status: "queued", waiting_on: [] }))).toBe("queued")
})

test("escFence names the newest message the view shows that isn't unread, or none", () => {
  const msg = (id: string, unread = false) => ({ id, unread }) as Message
  expect(escFence([msg("R1:01"), msg("R1:02"), msg("R1:03", true)])).toEqual({ seen: "R1:02" })
  expect(escFence([msg("R1:01", true)])).toEqual({ seen: null })
  expect(escFence([])).toEqual({ seen: null })
  // The newest by id, which sorts in log order, wherever the view places it: a queued message a turn read shows
  // before the reply that ended as it was taken.
  expect(escFence([msg("R1:000000000009"), msg("R1:000000000007"), msg("R1:000000000011", true)])).toEqual({
    seen: "R1:000000000009",
  })
  expect(escFence([msg("01JB0000000000000000000002:000000000001"), msg("01JB0000000000000000000001:000000000005")])).toEqual({
    seen: "01JB0000000000000000000002:000000000001",
  })
})
