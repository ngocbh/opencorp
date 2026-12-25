/** A real office's stop and start in the middle of all its work: commands, a Codex and a Claude Code turn in the
 *  background, a command a reply waits on, an SOP thread's step and an open approval card. */
import fs from "node:fs"
import path from "node:path"
import { inspectRun } from "@ngocbh/yian/run"
import { isInstrumentNote, type Message, type Question } from "@opencorp/protocol"
import { expect, test } from "bun:test"
import { parse, stringify } from "yaml"
import * as fc from "../../src/testing/fake_codex.ts"
import type { ScriptedReply } from "../../src/testing/fake_llm.ts"
import { git } from "../company/helpers.ts"
import { waitFor } from "../helpers.ts"
import { sandboxAvailable } from "../runtime/sandbox/helpers.ts"
import { alive, folder, openOffice, type RunningOffice } from "./helpers.ts"

const WAIT = { timeout: 60_000 }

/** An SOP of one step, whose agent has a shell. */
const BUILD = `id: build
name: build
input:
  task: !str
nodes:
  work:
    kind: agent
    input: {task: "\${input.task}"}
    output: !str
    prompt: "\${task}"
    tools: [terminal]
output: \${work.output}
`

/** Gives Minh both harnesses and the SOP `build`, and lets him run `sh job.sh` and the harnesses' tools unasked. */
function equip(office: RunningOffice): void {
  const { company } = office.paths
  const at = (name: string) => path.join(company, "people/minh", name)
  const minh = parse(fs.readFileSync(at("person.yaml"), "utf8")) as Record<string, unknown>
  const given = { ...minh, tools: ["yian", "codex", "claude"], sops: [{ flow: "build.yaml" }] }
  fs.writeFileSync(at("person.yaml"), stringify(given))
  fs.writeFileSync(at("build.yaml"), BUILD)
  const allow = [["command", "sh job.sh *"], ["tool", "host codex *"], ["tool", "host claude *"]]
  const rules = allow.map(([kind, pattern]) => ({ effect: "allow", kind, pattern }))
  fs.writeFileSync(at("rules.yaml"), stringify({ rules }))
  git(company, "add", "-A")
  git(company, "commit", "-qm", "equip minh")
}

test.skipIf(!sandboxAvailable())(
  "an office stopped in the middle of all its work lets it go, and its next start takes each up once",
  async () => {
    const office = await openOffice({
      codexScript: { turns: [[...fc.agentMessage("a1", "On it."), { sleep: 120 }]] },
      claudeScript: { turns: [[{ say: "On it." }, { sleep: 120 }]] },
    })
    equip(office)
    const { llm } = office
    const cwd = folder(path.join(office.root, "project"))
    fs.writeFileSync(path.join(cwd, "job.sh"), 'echo "$1" >> ran.txt\nsleep 120\n')
    const ran = () => {
      const file = path.join(cwd, "ran.txt")
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []
    }
    /** The model's call of tool `name`, whose reply waits on it for `wait` seconds at most. */
    const call = (name: string, args: Record<string, unknown>, wait: number): ScriptedReply => ({
      tool_calls: [{ name, arguments: { ...args, wait } }],
    })
    const run = (command: string, wait: number) => call("terminal_run", { command, why: "asked" }, wait)
    const job = (word: string, wait: number) => run(`sh job.sh ${word}`, wait)
    /** What only the requests of the chat or thread `word` hold. */
    const task = (word: string) => `task:${word}`
    const HELD: ScriptedReply = { content: "lost", hold: true }
    const person = await office.person("minh")
    const ids: Record<string, string> = {}
    /** A chat `word`, whose first message the model answers with `replies`. */
    const chat = async (word: string, mode: string, ...replies: ScriptedReply[]) => {
      ids[word] = await office.startChat(person, cwd)
      await office.post(`/sessions/${ids[word]}/mode`, { mode })
      llm.script(...replies.map((reply) => ({ match: task(word), ...reply })))
      await office.prompt(ids[word], task(word))
    }
    const said = (file: string) => fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("On it.")

    await chat("rests", "auto", job("rests", 0), { content: "Started." })
    await office.settled(ids.rests!, ["Started."])
    // Three replies at work beside what they started in the background.
    await chat("works", "auto", job("works", 0), HELD)
    await chat("codex", "auto", call("codex_start", { message: "Fix it." }, 0), HELD)
    await waitFor(() => said(path.join(office.root, "codex/rpc.jsonl")), { ...WAIT, what: "Codex's turn" })
    await chat("claude", "auto", call("claude_start", { message: "Fix it." }, 0), HELD)
    await waitFor(() => said(path.join(office.root, "claude/state/log.jsonl")), { ...WAIT, what: "Claude Code's turn" })
    await llm.waitForRequests(8, WAIT.timeout)
    await chat("waits", "auto", job("waits", 100))
    llm.script({ match: task("thread"), ...job("thread", 100) })
    const start = { sop: "build", inputs: { task: task("thread") }, cwd, mode: "auto" }
    ids.thread = (await office.post("/people/minh/sops", start)).id
    await chat("asks", "ask", run("echo asks >> ran.txt", 30))
    const cards = (): Promise<Question[]> => office.get("/questions", { session: ids.asks! })
    const isOpen = async () => (await cards()).some((card) => card.status === "open")
    await waitFor(isOpen, { ...WAIT, what: "the card" })
    await waitFor(() => ran().length === 4, { ...WAIT, what: "the commands" })

    const CUT = ["works", "codex", "claude", "waits", "thread"]
    const logs = await Promise.all(CUT.map(async (word) => (await office.session(ids[word]!)).run_ids[0] as string))

    // One worker never hears the stop: it is killed, and holds up none of the others.
    const frozen = await office.worker(ids.waits!)
    process.kill(frozen, "SIGSTOP")
    await office.opencorp(["stop"], { cwd })
    expect(alive(frozen)).toBe(false)
    for (const runId of logs) {
      const log = path.join(office.paths.runs, runId, "log.jsonl")
      expect(inspectRun(log).status).toBe("crashed")
      expect(fs.readFileSync(log, "utf8")).not.toMatch(/"kind":"(run_stopped|background_cancelled)"/)
    }

    // A reply at work reads its call's end before it goes on, or right after.
    const went = { content: "Went on." }
    for (const word of ["rests", "works", "works", "codex", "codex", "claude", "claude", "waits", "thread"]) {
      llm.script({ match: task(word), ...went })
    }
    await office.opencorp(["start"], { cwd })
    const messages = (word: string): Promise<Message[]> => office.get(`/sessions/${ids[word]}/messages`)
    const textOf = (m: Message) => m.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
    const notes = async (word: string) => (await messages(word)).filter(isInstrumentNote).map(textOf)
    const ENDS = {
      rests: "shell 1 (gone): `sh job.sh rests` ended with no exit code: it was stopped when the office stopped",
      works: "shell 1 (gone): `sh job.sh works` ended with no exit code: it was stopped when the office stopped",
      codex: "codex 1: its turn was stopped when the office stopped",
      claude: "claude 1: its turn was stopped when the office stopped",
    }
    /** Each chat took its call's end once, replied since, and rests in the run it had. */
    const settled = async () => {
      for (const [word, end] of Object.entries(ENDS)) {
        const wentOn = async () => {
          const [status, told, all] = [await office.status(ids[word]!), await notes(word), await messages(word)]
          return status === "idle" && told.length > 0 && textOf(all.at(-1)!) === "Went on."
        }
        await waitFor(wentOn, { ...WAIT, what: `${word} to go on` })
        const told = (await notes(word)).map((text) => text.split("\n")[0])
        expect([told, (await office.session(ids[word]!)).run_ids.length]).toEqual([[end], 1])
      }
    }
    await settled()
    // The command a reply waited on isn't run again: its reply reads how it ended.
    await office.settled(ids.waits!, ["Went on."])
    const waited = (await messages("waits")).flatMap((m) => m.parts.filter((part) => part.type === "tool"))
    expect(waited.map((part) => part.output)).toEqual([expect.stringContaining("it was stopped when the office stopped")])
    await office.ended(ids.thread!)
    expect((await office.session(ids.thread!)).result).toBe("Went on.")

    // The card is open still, and a second stop and start change nothing.
    const asked = llm.requests().length
    await office.opencorp(["restart"], { cwd })
    await settled()
    expect([llm.requests().length, (await cards()).map((card) => card.status)]).toEqual([asked, ["open"]])
    expect(ran().sort()).toEqual(["rests", "thread", "waits", "works"])
    llm.script({ match: task("asks"), ...went })
    await office.post(`/questions/${(await cards())[0]!.id}/answer`, { answer: "Yes", answer_kind: "option" })
    await office.settled(ids.asks!, ["Went on."])
    expect(ran().filter((word) => word === "asks")).toHaveLength(1)
    expect(fs.readFileSync(path.join(office.paths.office, "office.log"), "utf8")).not.toContain(" ERROR ")
  },
  180_000,
)
