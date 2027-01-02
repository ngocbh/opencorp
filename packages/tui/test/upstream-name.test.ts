import { expect, test } from "bun:test"
import path from "node:path"

const repo = path.join(import.meta.dir, "..", "..", "..")

// Keep the fork's record, the old default theme alias and the login file the sandbox hides.
const RECORD = new Set(["packages/tui/LICENSE", "packages/tui/UPSTREAM", "packages/tui/INVENTORY.md", "packages/tui/test/upstream-name.test.ts"])
const ALIAS = 'packages/tui/src/theme/index.ts:export const RENAMED_THEMES: Record<string, string> = { opencode: "opencorp", agentcorp: "opencorp" }'
const LOGIN = 'packages/office/src/util/hidden.ts:    ".local/share/opencode/auth.json",'

test("only the fork's record, theme alias and hidden login path name OpenCode", () => {
  const grep = Bun.spawnSync(["git", "grep", "-i", "opencode", "--", "packages"], { cwd: repo })
  const hits = grep.stdout
    .toString()
    .split("\n")
    .filter((line) => line && !RECORD.has(line.split(":")[0]) && line !== ALIAS && line !== LOGIN)
  expect(hits).toEqual([])
})
