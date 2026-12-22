/** The home's hidden paths, as written: which of them a listed folder opens. */
import { expect, test } from "bun:test"
import { HIDDEN_HOME_PATHS, hiddenUnder } from "../../src/util/hidden.ts"

test("the list hides the usual credentials, and keeps npm's and the GitHub CLI's readable", () => {
  const paths = HIDDEN_HOME_PATHS.map((entry) => entry.path)
  for (const p of [".ssh", ".aws", ".git-credentials", ".zsh_history", ".config/gcloud", "Library", ".opencorp", ".codex"])
    expect(paths).toContain(p)
  for (const p of [".npmrc", ".config", ".config/gh", ".tool-versions", ".asdf"]) expect(paths).not.toContain(p)
  expect(new Set(paths).size).toBe(paths.length)
  // Each re-opened folder is inside its own entry.
  for (const { path, reopen = [] } of HIDDEN_HOME_PATHS)
    for (const open of reopen) expect(open.startsWith(`${path}/`)).toBe(true)
})

test.each([
  ["~/.ssh", ["~/.ssh"]],
  ["~/.ssh/", ["~/.ssh"]],
  ["~/x/../.ssh", ["~/.ssh"]],
  // Inside a hidden folder: only that part opens, and it is named by the entry.
  ["~/.aws/sso", ["~/.aws"]],
  ["~/.config", ["~/.config/gcloud", "~/.config/op"]],
  ["~/Library", ["~/Library"]],
  ["~/Library/Mail", ["~/Library"]],
  // Open already.
  ["~/Library/Caches", []],
  ["~/Library/Caches/pip", []],
  ["~/.cargo", []],
  ["~/.sshx", []],
  // Only paths written from the home are compared.
  ["/data/shared", []],
])("a folder listed as %s opens %j", (folder, expected) => {
  const found = hiddenUnder(folder)
  expect(found.slice(0, expected.length)).toEqual(expected)
  if (expected.length < 2) expect(found).toEqual(expected)
})

test("the whole home opens every hidden path", () => {
  expect(hiddenUnder("~/")).toEqual(HIDDEN_HOME_PATHS.map((entry) => `~/${entry.path}`))
})
