import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Global } from "../../src/core/global"

/** Makes `texts`, oldest first, the whole prompt history the next TUI reads. The app keeps it under the preload's
 *  OPENCORP_HOME, which every test file shares, and an earlier test's app may still be adding a text it sent: it is
 *  written again until it holds only these. */
export async function seedHistory(...texts: string[]) {
  const file = path.join(Global.Path.state, "prompt-history.jsonl")
  const content = texts.map((text) => JSON.stringify(text) + "\n").join("")
  mkdirSync(Global.Path.state, { recursive: true })
  for (let i = 0; i < 20; i++) {
    writeFileSync(file, content)
    await Bun.sleep(50)
    if (readFileSync(file, "utf8") === content) return
  }
  throw new Error("the prompt history kept changing")
}
