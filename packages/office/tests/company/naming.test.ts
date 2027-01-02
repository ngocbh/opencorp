/** Naming rules: person handles, and people's names and handles as Yian reads them. */
import { expect, test } from "bun:test"
import { handleProblem, labelProblems, nameRefusal, RESERVED_HANDLES, reservedHandle } from "../../src/company/naming.ts"

test("a good handle has no problem", () => {
  expect(handleProblem("minh-anh")).toBeNull()
})

test("a bad handle says why", () => {
  const problem = handleProblem("Hong Ngoc")
  expect(problem).toContain("pattern")
  expect(problem).not.toContain("Hong Ngoc")
})

test("the names the office and Yian speak as are reserved, whatever their case", () => {
  expect([...RESERVED_HANDLES]).toEqual(["office", "opencorp", "yian"])
  for (const handle of RESERVED_HANDLES) expect(handleProblem(handle)).toBe("is reserved for the office itself")
  expect(reservedHandle("Office")).toBe(true)
  expect(reservedHandle("OPENCORP")).toBe(true)
  expect(reservedHandle("offices")).toBe(false)
  expect(handleProblem("offices")).toBeNull()
})

test("two people may share a name: their handles tell them apart", () => {
  expect(labelProblems([{ handle: "minh", name: "Minh Nguyen" }, { handle: "minh2", name: "Minh Nguyen" }])).toEqual([])
})

test("a name may read as another's, by case or by Unicode's confusables: a Cyrillic lookalike", () => {
  // The first letter of the second name is Cyrillic.
  expect(labelProblems([{ handle: "ada", name: "Ada" }, { handle: "ada-2", name: "\u0410da" }])).toEqual([])
  expect(labelProblems([{ handle: "minh", name: "Minh" }, { handle: "minh-2", name: "minh" }])).toEqual([])
})

test("Kim and Kirn read alike: as names they may, as handles they clash", () => {
  expect(labelProblems([{ handle: "kim", name: "Kim" }, { handle: "kirn", name: "Kirn" }])).toEqual([
    {
      index: 1,
      field: "handle",
      kind: "clash",
      message: "@kirn reads as @kim by Unicode's confusables: Yian can't tell them apart",
    },
  ])
})

test("handles must still differ with their hyphens removed", () => {
  const people = ["li-ming", "liming", "li-ming-2"].map((handle) => ({ handle, name: "Li Ming" }))
  expect(labelProblems(people)).toEqual([{
    index: 1,
    field: "handle",
    kind: "clash",
    message: "@liming reads as @li-ming ignoring hyphens and allowing for Unicode lookalikes: Yian can't tell them apart",
  }])
})

test("a lookalike handle is refused, though the two share a name", () => {
  const people = [
    { handle: "minh", name: "Minh" },
    { handle: "rninh", name: "Minh" },
  ]
  expect(labelProblems(people).map(({ index, field, kind, message }) => [index, field, kind, message])).toEqual([
    [1, "handle", "clash", "@rninh reads as @minh by Unicode's confusables: Yian can't tell them apart"],
  ])
})

test("a name holding an invisible character is refused with Yian's reason", () => {
  expect(labelProblems([{ handle: "ada", name: "Ada" }, { handle: "ada-2", name: "Ada\u200b" }])).toEqual([
    {
      index: 1,
      field: "name",
      kind: "refused",
      message: "@ada-2's name holds an invisible or control character (U+200B)",
    },
  ])
})

test("a name that doesn't show as written is refused: invisible or control characters, loose spaces, hidden marks", () => {
  expect(nameRefusal("Minh\u202eAnh")).toBe("holds an invisible or control character (U+202E)")
  expect(nameRefusal("Minh\u0007")).toBe("holds an invisible or control character (U+0007)")
  expect(nameRefusal("Minh  Anh")).toBe("has whitespace at an end, doubled, or other than a space")
  expect(nameRefusal("Minh\u2028Anh")).toBe("has whitespace at an end, doubled, or other than a space")
  expect(nameRefusal("Li\u0307n")).toBe("puts a dot above an i or j, which reads as the plain letter")
  expect(nameRefusal("La\u0301\u0301n")).toBe("holds the same mark twice on one letter, which shows as once")
  expect(nameRefusal("")).toBe("is empty")
  expect(nameRefusal("Nguy\u1ec5n Minh")).toBeNull()
})

test("a name may read as a label only Yian gives: yian, office, a relay's or a child's", () => {
  for (const name of ["Yian", "Office", "Ana, via Minh", "Build r1"]) expect(nameRefusal(name)).toBeNull()
  // Yian refuses a name for not showing as written before it reads it as a label of its own.
  expect(nameRefusal("Office\u200b")).toBe("holds an invisible or control character (U+200B)")
  expect(labelProblems([{ handle: "r1", name: "Yian" }])).toEqual([
    { index: 0, field: "handle", kind: "refused", message: "@r1's handle reads as a child run's (<flow> r<n>)" },
  ])
})

test("an emoji Unicode recommends shows as one, its joiners and selectors with it; a joiner elsewhere is refused", () => {
  const emoji = {
    technologist: "\u{1f469}\u200d\u{1f4bb}",
    rainbowFlag: "\u{1f3f3}\ufe0f\u200d\u{1f308}",
    england: "\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}",
    heart: "\u2764\ufe0f",
    thumbsUp: "\u{1f44d}\u{1f3fd}",
    keycap: "1\ufe0f\u20e3",
    grin: "\u{1f600}",
  }
  for (const name of [
    `Nguy\u1ec5n Minh ${emoji.technologist}`,
    `${emoji.rainbowFlag} Lan`,
    `Kai ${emoji.england}`,
    emoji.heart,
    `${emoji.thumbsUp} Lan`,
    `Lan ${emoji.keycap}`,
  ]) {
    expect(nameRefusal(name)).toBeNull()
  }
  // Three faces joined aren't one emoji, so each joiner shows as nothing between two.
  const faces = [emoji.grin, emoji.grin, emoji.grin].join("\u200d")
  expect(nameRefusal(faces)).toBe("holds an invisible or control character (U+200D)")
  expect(nameRefusal("Lan\u200dKai")).toBe("holds an invisible or control character (U+200D)")
  expect(nameRefusal("Lan\ufe0f")).toBe("holds an invisible or control character (U+FE0F)")
  expect(nameRefusal(`${emoji.technologist}\u200b`)).toBe("holds an invisible or control character (U+200B)")
})

test("a handle that isn't one, or is reserved, or is taken twice is left to those checks", () => {
  const people = [
    { handle: "minh", name: "Minh" },
    { handle: "minh", name: "Minh Anh" },
    { handle: "office", name: "Desk" },
    { handle: "Hong Ngoc", name: "Hong" },
  ]
  expect(labelProblems(people)).toEqual([])
})
