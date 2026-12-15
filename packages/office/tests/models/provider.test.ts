/** What a run on a connection gets: defaults, checked fields, refused env names and values, and errors that never
 *  echo them; and a saved key that reaches the model and nothing else. */
import fs from "node:fs"
import path from "node:path"
import { inspect } from "node:util"
import { expect, setDefaultTimeout, test } from "bun:test"
import type { LiveEvent, Part } from "@opencorp/protocol"
import { OFFICE } from "@opencorp/protocol"
import { Provider, ProviderError } from "../../src/models/provider.ts"
import { Transcript } from "../../src/features/chat/transcript.ts"
import { LiveRelay } from "../../src/features/chat/live.ts"
import type { Frame } from "../../src/runtime/worker/channel.ts"
import { decode, encode } from "../../src/runtime/worker/codec.ts"
import type { OfficeTool } from "../../src/runtime/worker/rpc.ts"
import type { SpawnLog, Worker } from "../../src/runtime/worker/spawn.ts"
import { envText, tempDir } from "../helpers.ts"
import { openStore } from "../runtime/store/helpers.ts"
import { base, makeJob, makeRegistry, Recorder, recordFrames, runWorker } from "../runtime/worker/helpers.ts"
import { fakeLlm, send, TemplateOffice, templateJob } from "../features/chat/helpers.ts"

setDefaultTimeout(60_000)

const SENTINEL = "sk-sentinel-4b1d9e"

/** The error `Provider.parse` throws for `data`; fails unless it is a `ProviderError` with no cause. */
function refusal(data: unknown): ProviderError {
  let error: unknown
  try {
    Provider.parse(data)
  } catch (e) {
    error = e
  }
  expect(error).toBeInstanceOf(ProviderError)
  expect((error as Error).cause).toBeUndefined()
  return error as ProviderError
}

/** Fails if `error`'s message or its inspected form holds any of `texts`. */
function expectNoneOf(error: Error, ...texts: string[]): void {
  for (const text of texts) {
    expect(error.message).not.toContain(text)
    expect(inspect(error)).not.toContain(text)
  }
}

test("nothing given means no model, no store and no prices", () => {
  expect(Provider.parse({}).toJSON()).toEqual({ llm_config: null, env: {}, prices: {}, store: null, id: null, method: null })
})

test("reads config env and prices", () => {
  const provider = Provider.parse({
    llm_config: { connection: OFFICE, provider: "anthropic", model: "claude-x" },
    env: { ANTHROPIC_BASE_URL: "https://llm.example" },
    prices: { "claude-x": { input: 3, output: 15 } },
  })
  expect(provider.llm_config).toEqual({ connection: OFFICE, provider: "anthropic", model: "claude-x" })
  expect(provider.env).toEqual({ ANTHROPIC_BASE_URL: "https://llm.example" })
  expect(provider.prices).toEqual({ "claude-x": { input: 3, output: 15 } })
})

test("prices may list cache read and write rates", async () => {
  const price = { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 }
  expect(Provider.parse({ prices: { "claude-x": price } }).prices).toEqual({ "claude-x": price })
})

test.each([{ cache_read: -1 }, { cache_write: -1 }, { cache_read: "x" }])(
  "a cache rate that isnt a non-negative number is refused [%o]",
  async (rate) => {
    expect(refusal({ prices: { m: { input: 1, output: 1, ...rate } } }).message).toMatch(/prices/)
  },
)

test.each([
  "ANTHROPIC_API_KEY",
  "GH_TOKEN",
  "CLIENT_SECRET",
  "DB_PASSWORD",
  "PASSWORD_FILE",
  "openai_api_key",
  "OPENAI_APIKEY",
  "DB_PASS",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AWS_CREDENTIALS",
])("a credential in env is refused [%s]", async (name) => {
  const error = refusal({ env: { [name]: SENTINEL } })
  expect(error.message).toMatch(/a model's key is saved with its connection/)
  expectNoneOf(error, SENTINEL)
})

test.each([
  `https://user:${SENTINEL}@proxy.example:3128`,
  `http://${SENTINEL}@llm.example`,
  `socks5://u:${SENTINEL}@h`,
  `  https://u:${SENTINEL}@h`,
  `\thttp://${SENTINEL}@h`,
])("a url with credentials in env is refused [%s]", async (url) => {
  const error = refusal({ env: { HTTPS_PROXY: url } })
  expect(error.message).toMatch(/HTTPS_PROXY/)
  expectNoneOf(error, SENTINEL)
})

test.each(["https://proxy.example:3128", "http://llm.example/v1?user=a@b", "/etc/ssl/ca.pem", "a@b.example"])(
  "settings that arent credentials are kept [%s]",
  async (value) => {
    expect(Provider.parse({ env: { HTTPS_PROXY: value } }).env).toEqual({ HTTPS_PROXY: value })
  },
)

test.each(
  [{ [`${SENTINEL}_KEY`]: "v" }, { [SENTINEL]: 5 }, { [SENTINEL]: "https://u:p@h" }].map(
    (env) => [JSON.stringify(env), env] as const,
  ),
)("an env name that isnt a variable name is never echoed [%s]", async (_label, env) => {
  const error = refusal({ env })
  expectNoneOf(error, SENTINEL)
})

test.each(
  [{ [SENTINEL]: "v" }, { api_key: SENTINEL }, { prices: { m: { input: 1, output: 1, [SENTINEL]: 1 } } }].map(
    (data) => [JSON.stringify(data), data] as const,
  ),
)("an extra field is never named [%s]", async (_label, data) => {
  const error = refusal(data)
  expect(error.message).toMatch(/an extra field/)
  expect(error.message).toMatch(/is not allowed/)
  expectNoneOf(error, SENTINEL, "api_key")
})

test.each(
  [{ [SENTINEL]: { input: "x", output: 1 } }, { [SENTINEL]: { input: -1, output: 1 } }, { [SENTINEL]: 5 }].map(
    (prices) => [JSON.stringify(prices), prices] as const,
  ),
)("a model name in prices is never echoed [%s]", async (_label, prices) => {
  const error = refusal({ prices })
  expect(error.message).toMatch(/prices/)
  expectNoneOf(error, SENTINEL)
})

test.each([
  "BUN_OPTIONS",
  "BUN_INSTALL",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "NODE_OPTIONS",
  "NODE_PATH",
])("a runtime or loader variable in env is refused [%s]", async (name) => {
  const error = refusal({ env: { [name]: "x" } })
  expect(error.message).toContain(name)
})

test.each([
  ["a name setting NODE_OPTIONS", "NODE_OPTIONS=--require=/tmp/x.js", ""],
  ["a name holding a key", `OPENAI_API_KEY=${SENTINEL}`, ""],
  ["an empty name", "", "x"],
  ["a NUL in a name", "A\0B", "x"],
  ["a NUL in a value", "HTTPS_PROXY", `http://p\0${SENTINEL}`],
])("an env name or value a spawn cant pass is refused [%s]", async (_label, name, value) => {
  const error = refusal({ env: { [name]: value } })
  expectNoneOf(error, SENTINEL, "--require")
})

test("runtime settings that arent loader variables are kept", async () => {
  // BUNDLE_PATH sits just outside the BUN_ prefix.
  const kept = { NODE_ENV: "production", BUNDLE_PATH: "/b", NODE_EXTRA_CA_CERTS: "/etc/ssl/ca.pem" }
  expect(Provider.parse({ env: kept }).env).toEqual(kept)
})

/** The regular files under `root` (symlinks not followed), relative to it, whose bytes hold `text`. One that goes
 *  between the listing and its read, as the store's SQLite journal may, holds nothing. */
function filesHolding(root: string, text: string): string[] {
  if (!fs.existsSync(root)) return []
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile() && readIfThere(path.join(d.parentPath, d.name))?.includes(text) === true)
    .map((d) => path.relative(root, path.join(d.parentPath, d.name)))
}

/** `file`'s bytes, or null when it went after it was listed. */
function readIfThere(file: string): Buffer | null {
  try {
    return fs.readFileSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

/** Handlers whose `event` records the frame, then throws an error whose message is the key. */
class LeakyRecorder extends Recorder {
  override event(worker: unknown, frame: Frame): void {
    super.event(worker, frame)
    throw new Error(SENTINEL)
  }
}

/** `Base`'s handlers that also hand each stream frame to `relay`, and detach the worker from it at its exit, as the
 *  office's do. */
function relaying<B extends new (...args: any[]) => Recorder>(Base: B, relay: LiveRelay) {
  return class extends Base {
    override stream(worker: unknown, frame: Frame): void {
      super.stream(worker, frame)
      relay.frame(worker as Worker, frame.frame)
    }

    override exited(worker: unknown, returncode: number | null): void {
      super.exited(worker, returncode)
      relay.detach(worker as Worker)
    }
  }
}

test("a saved key reaches the model and nothing else", async () => {
  // The key stays in its store: never in a frame, a file the run leaves, a log line (the registry's log stands in for
  // office.log), the worker's env, or the live relay's bus events and log lines; on a failed turn too.
  const where = base()
  const fake = await fakeLlm()
  const store = openStore()
  const lines: string[] = []
  const log: SpawnLog = (level, line) => void lines.push(`${level} ${line}`)
  const registry = makeRegistry(store, { log })
  const frames = recordFrames()
  const sessionDir = path.join(where.root, "sessions", "s1")
  const events: LiveEvent[] = []
  const relayLines: string[] = []
  const relay = new LiveRelay({
    bus: { publishLive: (event) => void events.push(event) },
    transcript: new Transcript(where.runs),
    log: (line) => void relayLines.push(line),
  })
  const envs: string[] = []
  const inFlight: unknown[] = []
  const echo: OfficeTool = {
    description: "Return text.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    call: (args) => {
      // The worker is blocked on this reply, so it is still running.
      envs.push(envText(registry.get("s1")!.pid))
      inFlight.push(relay.calls("r1"))
      return String(args.text)
    },
  }
  // In a store of its own, outside the folders scanned below.
  const provider = await fake.provider({ apiKey: SENTINEL })
  const on = { llm_config: provider.llm_config!, connections: provider.store, allow_connections: [OFFICE] }

  fake.script({ tool_calls: [{ name: "toolbox_echo", arguments: { text: "ping" } }] }, { content: "done" })
  const ok = new (relaying(Recorder, relay))({ tools: { toolbox: { echo } } })
  await runWorker(registry, makeJob(where, "flows/tools.yaml", on, ok), ok, sessionDir)
  fake.script({ error: 401 })
  // Its handler throws the key, so the log scan meets a real line on an error path.
  const refused = new (relaying(LeakyRecorder, relay))({ tools: { toolbox: { echo } } })
  const job = makeJob(where, "flows/tools.yaml", { run_id: "r2", ...on }, refused)
  await runWorker(registry, job, refused, sessionDir)
  // A template chat turn: the relay shows only a chat's replies, so this run is the one that puts events on the bus.
  fake.script({ content: "Hello from the chat." })
  const chatting = new (relaying(TemplateOffice, relay))()
  const chat = templateJob("chat", chatting, {}, {
    runs: where.runs,
    runId: "r3",
    ...on,
    deliver: [send("s1", "hi")],
  })
  await runWorker(registry, chat, chatting, sessionDir)

  const leaks = [
    ...frames.filter((f) => f.includes(SENTINEL)).map((f) => `frame ${f}`),
    ...fake.requests().filter((r) => encode(r).includes(SENTINEL)).map(() => "a model request"),
    ...[sessionDir, where.runs, path.dirname(store.path)].flatMap((root) =>
      filesHolding(root, SENTINEL).map((rel) => `file ${path.join(root, rel)}`),
    ),
    ...lines.filter((line) => line.includes(SENTINEL)).map((line) => `log line ${line}`),
    ...envs.filter((text) => text.includes(SENTINEL)).map(() => "the worker env"),
    ...(encode(refused.outcome?.failure ?? null).includes(SENTINEL) ? ["the failure"] : []),
    ...events.filter((event) => encode(event).includes(SENTINEL)).map((event) => `bus event ${encode(event)}`),
    ...relayLines.filter((line) => line.includes(SENTINEL)).map((line) => `relay log line ${line}`),
  ]
  expect(leaks).toEqual([])
  // The scan reads both directions: the worker's tool call came in through the office's channel.
  expect(frames.some((f) => (decode(f) as Frame).type === "tool_call")).toBe(true)
  // ...and its live frames: a snapshot and the records after it.
  const live = frames.map((f) => decode(f) as Frame).filter((f) => f.type === "stream")
  const liveTypes = new Set(live.map((f) => (f.frame as Frame).type))
  expect(liveTypes).toContain("snapshot")
  expect(liveTypes).toContain("record")
  // The relay ran on those frames: it followed r1 while its tool ran, and published r3's reply.
  expect(inFlight).toHaveLength(1)
  expect(inFlight[0]).not.toBeNull()
  expect(events.length).toBeGreaterThan(0)
  // The reply streams as deltas, so no one event holds it whole; a follower that meets the part already
  // finished publishes it whole in the part's update instead.
  const deltas = events.flatMap((event) => (event.type === "part.delta" ? [event.data.text as string] : []))
  const written = events.flatMap((event) => (event.type === "part.updated" ? [event.data.part as Part] : []))
  const reply = deltas.length > 0 ? deltas.join("") : written.filter((part) => part.type === "text").at(-1)?.text
  expect(reply).toBe("Hello from the chat.")
  expect(relayLines).toEqual([])
  // ...and real log lines: the failing handler's, with the error's type only.
  expect(lines).toContain(`ERROR worker s1 handler event failed (Error)`)
  expect(envs).toHaveLength(1)
  // The scan reads every run log, run_started included.
  expect(filesHolding(where.runs, '"kind":"run_started"').sort()).toEqual([
    "r1/log.jsonl",
    "r2/log.jsonl",
    "r3/log.jsonl",
  ])
  // The key did travel, to the model.
  expect(new Set(fake.authorizations())).toEqual(new Set([`Bearer ${SENTINEL}`]))
  expect(encode(ok.frames)).toContain("ToolCallFinished")
  expect(ok.outcome?.status).toBe("succeeded")
  expect(ok.returncode).toBe(0)
  expect(refused.outcome?.status).toBe("failed")
  expect(refused.outcome?.failure).toBeTruthy()
  expect(chatting.outcome?.status).toBe("waiting")
  expect(fs.existsSync(path.join(sessionDir, "worker.log"))).toBe(true)
})
