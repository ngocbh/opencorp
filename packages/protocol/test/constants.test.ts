import { expect, test } from "bun:test"
import {
  APPROVAL_NO, APPROVAL_YES, approvalAlwaysOption, approvalSessionOption, base64Size, Handle, isInstrumentNote, MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS, MAX_IMAGE_BASE64, MAX_IMAGE_PIXELS, MAX_IMAGE_SIDE, Message, PAIR_CODE_TTL_MS,
} from "@opencorp/protocol"

test("a pairing code lives five minutes", () => {
  expect(PAIR_CODE_TTL_MS).toBe(5 * 60_000)
})

test("a send holds at most 20 images, 20 MiB of them in all, each fit to 2000 px a side and 5 MiB of base64", () => {
  expect([MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_IMAGE_BASE64]).toEqual([20, 20 * 1024 * 1024, 5 * 1024 * 1024])
  expect([MAX_IMAGE_SIDE, MAX_IMAGE_PIXELS]).toEqual([2000, 50_000_000])
})

test("base64 takes four characters for every three bytes or part of three", () => {
  expect([0, 1, 2, 3, 4, 6, 7].map(base64Size)).toEqual([0, 4, 4, 4, 8, 8, 12])
  for (const n of [0, 1, 2, 3, 100, 1001]) expect(base64Size(n)).toBe(Buffer.alloc(n).toString("base64").length)
})

test("an approval card's Yes options name the rules they add, and always the agent whose file keeps them", () => {
  expect([APPROVAL_YES, APPROVAL_NO]).toEqual(["Yes", "No"])
  expect(approvalSessionOption(["rm -rf build", "make clean"])).toBe(
    "Yes, and don't ask again this session for: rm -rf build, make clean",
  )
  expect(approvalAlwaysOption(["make clean"], "minh")).toBe("Yes, and always allow for @minh: make clean")
})

test("an instrument's note is a user message the office marks with its instrument, whatever its author says", () => {
  const note = Message.parse({
    id: "r1:000000000007",
    session_id: "01JA1H0000000000000000000A",
    role: "user",
    instrument: { id: "01JA1X0000000000000000000A", name: "shell 1" },
    parts: [{ id: "r1:000000000007:0", type: "text", text: "shell 1: `make` ended, exit 2" }],
    created_at: "2026-11-22T00:00:00.000Z",
  })
  expect(note.author).toBeNull()
  expect(isInstrumentNote(note)).toBe(true)
  expect(isInstrumentNote({ ...note, instrument: null })).toBe(false)
  expect(isInstrumentNote({ ...note, role: "assistant" })).toBe(false)
  // A person's message is never one, and no handle can spell an instrument's name: handles hold no space.
  expect(isInstrumentNote(Message.parse({ ...note, instrument: null, author: "minh" }))).toBe(false)
  expect(Handle.safeParse("shell 1").success).toBe(false)
  expect(Message.safeParse({ ...note, author: "shell 1" }).success).toBe(false)
})
