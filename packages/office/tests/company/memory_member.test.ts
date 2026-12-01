/** The member a change to one of the company repo's memory folders wrote, as the office commits it. */
import { expect, test } from "bun:test"
import { appliedMember } from "../../src/company/memory_member.ts"

const applied = (path: unknown) => ({ ok: true, version: "v", result: { path } }) as never

test("a change that applied names its member", () => {
  expect(appliedMember(applied("MEMORY.md"))).toBe("MEMORY.md")
  expect(appliedMember(applied("repos/opencorp.md"))).toBe("repos/opencorp.md")
})

test("a change that didn't apply, or names no plain member path, names none", () => {
  expect(appliedMember({ ok: false, reason: "conflict", current: null })).toBeNull()
  for (const path of ["", "/etc/hosts", "../x.md", "a/../b.md", "./a.md", "a//b.md", "a/", "a\0b", 3, null]) {
    expect(appliedMember(applied(path))).toBeNull()
  }
})
