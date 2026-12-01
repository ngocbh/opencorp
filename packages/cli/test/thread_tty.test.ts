// An SOP thread in the TUI, end to end: a real office on a temp home, the TUI on a real terminal in a tmux server of its
// own, and the scripted model as the office's connection. A thread started from the chat shows in the bar under the
// chat's prompt; a click there opens it in the right pane, where its agent's question to the thread's person is a
// card; the answer typed there lets the run end, and the pane and the bar show its result.
import { afterAll, beforeAll, describe, expect, onTestFinished, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { createOfficeClient } from "@opencorp/client"
import { startOffice, type TestOffice } from "@opencorp/office/testing/office"
import { type Terminal, TMUX, terminal } from "./tmux"

setDefaultTimeout(180_000)

/** Words only the thread's requests hold: its task. */
const TASK = "Consult on the database for the billing service"

/** An SOP whose agent asks its person with the company group's `ask_question`, then answers with what it heard. */
const CONSULT = `id: consult
name: consult
input:
  task: !str
nodes:
  work:
    kind: agent
    tools: [company]
    input:
      task: \${input.task}
    output: !str
    system_prompt: "Ask your person what the task needs, then say what to do."
    prompt: "\${task}"
output: \${work.output}
`

/** Waits until `done()`, at most `ms`. */
async function until(done: () => boolean | Promise<boolean>, what: string, ms = 60_000) {
  for (const deadline = performance.now() + ms; !(await done()); await Bun.sleep(100))
    if (performance.now() > deadline) throw new Error(`never: ${what}`)
}

/** Whether process `pid` still runs `opencorp -s <sid>`. */
function running(pid: number, sid: string) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(sid)
  } catch {
    return false
  }
}

/** Commits `files` (repo path to text) to the company repo of `office`, which the office reads at HEAD. */
function commit(office: TestOffice, files: Record<string, string>, message: string) {
  const company = path.join(office.home, "company")
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(company, rel)), { recursive: true })
    fs.writeFileSync(path.join(company, rel), text)
  }
  const who = ["-c", "user.name=Thread Test", "-c", "user.email=thread-test@example.invalid"]
  const git = (...argv: string[]) => execFileSync("git", [...who, ...argv], { cwd: company, env: office.env, stdio: "pipe" })
  git("add", "-A")
  git("commit", "-qm", message)
}

/** Clicks the first cell of `text` on `t`'s screen, as a terminal reports a click to the TUI (SGR mouse). */
function click(t: Terminal, text: string) {
  const rows = t.screen().split("\n")
  const y = rows.findIndex((row) => row.includes(text))
  if (y < 0) throw new Error(`no ${text} on screen:\n${t.screen()}`)
  const at = `${rows[y]!.indexOf(text) + 1};${y + 1}`
  t.keys("-l", `\x1b[<0;${at}M\x1b[<0;${at}m`)
}

describe.skipIf(!TMUX)("an SOP thread on a real office, in the TUI", () => {
  let office: TestOffice
  beforeAll(async () => {
    office = await startOffice()
    // Minh lists the SOP.
    const person = path.join(office.home, "company", "people", "minh", "person.yaml")
    const text = fs.readFileSync(person, "utf8")
    expect(text).not.toContain("sops:")
    commit(office, { "people/minh/person.yaml": `${text.trimEnd()}\nsops:\n  - flow: consult.yaml\n`, "people/minh/consult.yaml": CONSULT }, "minh consults")
  }, 180_000)
  afterAll(async () => {
    await office?.stop()
  })

  test("a thread started from the chat opens from the bar; its question is answered in the pane, and its result shows", async () => {
    const root = fs.realpathSync(fs.mkdtempSync("/tmp/oc-thread."))
    const cwd = path.join(root, "project")
    fs.mkdirSync(cwd)
    office.llm.forget()
    const client = createOfficeClient({ socket: office.socket })
    const chat = await client.sessions.create({ person: "minh", cwd })
    const env = { HOME: root, PATH: "/usr/bin:/bin", OPENCORP_HOME: office.home, OPENCORP_BUN: process.execPath }
    const t = terminal({ env, root }, ["-s", chat.id], { size: [140, 40] })
    let tui: number | undefined
    onTestFinished(async () => {
      for (const deadline = performance.now() + 5000; tui !== undefined && running(tui, chat.id); ) {
        if (performance.now() > deadline) process.kill(tui, "SIGKILL")
        else await Bun.sleep(50)
      }
      fs.rmSync(root, { recursive: true, force: true })
    })
    onTestFinished(() => expect(office.llm.pending()).toEqual([]))
    await t.see("@minh auto")
    tui = t.pid()
    await until(async () => {
      const now = await client.sessions.get(chat.id)
      return now.status === "idle" && (now.run_ids ?? []).length > 0
    }, "the chat at its first turn")

    office.llm.script(
      { match: TASK, tool_calls: [{ id: "call_ask", name: "company_ask_question", arguments: { question: "Which database?" } }] },
      { match: `"tool_call_id":"call_ask"`, content: "Use Postgres, as you said." },
      // The chat hears the thread's end as one message.
      { match: "has ended. Its result", content: "Noted." },
    )
    const thread = await client.sessions.startSop(chat.id, { sop: "consult", inputs: { task: TASK } })
    expect(thread.name).toBe("consult r1")
    await t.see("? consult r1")
    click(t, "consult r1")
    await t.see("Which database?")
    await t.see("waiting on you")
    t.type("Postgres")
    await t.see("Use Postgres, as you said.")
    await t.see("✓ consult r1")
    await t.see("ctrl+r dismiss")
    const asked = await client.questions.list({ session: thread.id })
    expect(asked.map((q) => [q.question, q.answer, q.answered_by])).toEqual([["Which database?", "Postgres", "ngocbh"]])
    expect((await client.sessions.get(thread.id)).result).toBe("Use Postgres, as you said.")
    await until(() => office.llm.pending().length === 0, "the chat to hear the thread's end")
  })
})
