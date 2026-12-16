/** The office's connections: one Yian store, its default, sign-ins checked in a store of their own, resolve, prices by
 *  connection id, run hashes keyed on that id, and labels. */
import fs from "node:fs"
import path from "node:path"
import { inspect } from "node:util"
import { expect, onTestFinished, spyOn, test } from "bun:test"
import { ApiKeyCredentials, ConnectionStore, isStorageError, OAuthCredentials } from "@ngocbh/yian/llm_clients"
import { lockFile } from "@ngocbh/yian/platform"
import { OFFICE } from "@opencorp/protocol"
import {
  azureBaseUrl,
  BadConnectionName,
  commercialAzure,
  ConnectionGone,
  connectionLabel,
  Connections,
  configHash,
  type Login,
  leftSignIns,
  PENDING_LOCK,
  PENDING_PREFIX,
  PendingLogin,
  runConnections,
  runRecord,
  runSecrets,
  storeSecrets,
  SIGN_IN_UNHELD,
  SignInUnheld,
  STORE_FILE,
  storePath,
} from "../../src/models/connections.ts"
import { type Price, Provider, ProviderError } from "../../src/models/provider.ts"
import { writePrivate } from "../../src/util/private_files.ts"
import { tempDir } from "../helpers.ts"

const SENTINEL = "sk-ant-sentinel-a7d93c10e5b2"
const OTHER_KEY = "sk-ant-other-5f0e2b7c91d4"

/** `root/office` (0700). */
function officeDir(root = tempDir()): string {
  const office = path.join(root, "office")
  fs.mkdirSync(office, { mode: 0o700 })
  fs.chmodSync(office, 0o700)
  return office
}

const anthropic = (key = SENTINEL, model = "claude-x"): Login => ({
  provider: "anthropic",
  credentials: new ApiKeyCredentials(key),
  model,
})

const openai = (key = SENTINEL, model = "gpt-5.5", endpoint: string | null = null): Login => ({
  provider: "openai",
  credentials: new ApiKeyCredentials(key),
  model,
  endpoint,
})

const tokens = (n: number, expiresIn = 3600) =>
  new OAuthCredentials({
    accessToken: `access-${n}-0123456789`,
    refreshToken: `refresh-${n}-0123456789`,
    expiresAt: Date.now() / 1000 + expiresIn,
    accountId: "account-0123456789",
  })

const chatgpt = (n = 1, model = "gpt-5.5"): Login => ({ provider: "openai", credentials: tokens(n), model })

/** Saves `login` to `c` as `name` (`replace`: that name itself), through a store of its own as sign-ins do. */
async function save(
  c: Connections,
  name: string,
  login: Login,
  options: { replace?: boolean; prices?: Record<string, Price> } = {},
): Promise<string> {
  const pending = await PendingLogin.create(login, name, c.ensureDir())
  try {
    return await c.addFrom(pending, { name, ...options })
  } finally {
    pending.remove()
  }
}

function mode(file: string): number {
  return fs.statSync(file).mode & 0o7777
}

/** A `log` option that keeps its lines. */
function logs(): { lines: string[]; log: (line: string) => void } {
  const lines: string[] = []
  return { lines, log: (line) => lines.push(line) }
}

/** What `call` threw or rejected with; fails if it did neither. */
async function raised(call: () => unknown): Promise<unknown> {
  try {
    await call()
  } catch (error) {
    return error
  }
  throw new Error("expected an error")
}

function writeCatalog(office: string, providers: Record<string, Record<string, Price>>): void {
  fs.writeFileSync(path.join(office, "prices.json"), JSON.stringify({ etag: null, fetched_at: null, providers }))
}

const summarized = (reasoning: Record<string, unknown> = {}) => ({
  openai: { reasoning: { ...reasoning, summary: "auto" } },
})

/** A sign-in a crash left waiting in `c`'s folder a minute ago: a folder of its own holding a store with a key, and
 *  its lock held by no one (with `withLockFile`, the lock's file is there, as one taken and freed leaves it). */
async function crashedSignIn(c: Connections, withLockFile = false): Promise<string> {
  const folder = fs.mkdtempSync(path.join(c.ensureDir(), PENDING_PREFIX))
  await new ConnectionStore(path.join(folder, STORE_FILE)).add("lan", anthropic(OTHER_KEY))
  if (withLockFile) lockFile(path.join(folder, PENDING_LOCK), { private: true }).release()
  return aged(folder)
}

/** `folder`, last changed a minute ago: older than a sign-in's grace to take its lock (`PENDING_GRACE_MS`). */
function aged(folder: string): string {
  const then = new Date(Date.now() - 60_000)
  fs.utimesSync(folder, then, then)
  return folder
}

test("sweepPending goes on past a sign-in whose lock isn't safe to take, logging its type, and leaves a new one", async () => {
  const c = new Connections(officeDir())
  const dir = c.ensureDir()
  // First in order: one whose lock is a link, then one whose lock others can read. Each holds a key.
  const linked = path.join(dir, `${PENDING_PREFIX}-a`)
  const loose = path.join(dir, `${PENDING_PREFIX}-b`)
  for (const folder of [linked, loose]) {
    fs.mkdirSync(folder, { mode: 0o700 })
    await new ConnectionStore(path.join(folder, STORE_FILE)).add("lan", anthropic(OTHER_KEY))
  }
  fs.symlinkSync(path.join(dir, "elsewhere"), path.join(linked, PENDING_LOCK))
  fs.writeFileSync(path.join(loose, PENDING_LOCK), "", { mode: 0o644 })
  aged(linked)
  aged(loose)
  const left = await crashedSignIn(c)
  // Just made: `PendingLogin.create` makes its folder, then takes the lock.
  const young = fs.mkdtempSync(path.join(dir, PENDING_PREFIX))
  const lines: string[] = []
  expect(c.sweepPending((line) => lines.push(line))).toBe(1)
  expect([linked, loose, left, young].map((folder) => fs.existsSync(folder))).toEqual([true, true, false, true])
  // By type and reason: a lock's error names its file.
  expect(lines).toEqual([
    "a sign-in left unfinished can't be removed (FileLockError unsafe)",
    "a sign-in left unfinished can't be removed (FileLockError not-private)",
  ])
  aged(young)
  expect(c.sweepPending()).toBe(1)
  expect(fs.existsSync(young)).toBe(false)
})

test("a login that can't be held in a store of its own is refused in fixed words, and its folder goes", async () => {
  const c = new Connections(officeDir())
  const dir = c.ensureDir()
  const file = path.join(tempDir(), STORE_FILE)
  fs.writeFileSync(file, "{}", { mode: 0o644 })
  let refused: unknown = null
  try {
    new ConnectionStore(file).list()
  } catch (error) {
    refused = error
  }
  expect(isStorageError(refused)).toBe(true)
  const add = spyOn(ConnectionStore.prototype, "add").mockRejectedValueOnce(refused)
  onTestFinished(() => add.mockRestore())
  const error = await PendingLogin.create(anthropic(), "lan", dir).catch((e: unknown) => e)
  expect([error instanceof SignInUnheld, (error as Error).message]).toEqual([true, SIGN_IN_UNHELD])
  expect(fs.readdirSync(dir).filter((name) => name.startsWith(PENDING_PREFIX))).toEqual([])
})

test("sweepPending removes the sign-ins a crash left waiting, key and all, and leaves one in progress", async () => {
  const office = officeDir()
  const c = new Connections(office)
  // No folder yet: nothing to remove.
  expect(c.sweepPending()).toBe(0)
  await save(c, OFFICE, anthropic(), { replace: true })
  const left = [await crashedSignIn(c), await crashedSignIn(c, true)]
  // One in progress holds its lock until it is removed.
  const live = await PendingLogin.create(chatgpt(), "chatgpt", c.dir)
  // A file and a link that only share the prefix are the doctor's to name, not the sweep's to remove.
  fs.writeFileSync(path.join(c.dir, `${PENDING_PREFIX}note`), "")
  fs.symlinkSync(left[0]!, path.join(c.dir, `${PENDING_PREFIX}link`))
  const kept = fs.readdirSync(c.dir).filter((name) => !left.includes(path.join(c.dir, name))).sort()
  expect(leftSignIns(c.dir)).toEqual(left.sort())
  expect(c.sweepPending()).toBe(2)
  expect(fs.readdirSync(c.dir).sort()).toEqual(kept)
  expect(leftSignIns(c.dir)).toEqual([])
  expect(c.store.require(OFFICE).provider).toBe("anthropic")
  // The one in progress goes on, and its removal frees its lock.
  expect(await c.addFrom(live, { name: "chatgpt" })).toBe("chatgpt")
  live.remove()
  expect(fs.existsSync(path.dirname(live.store.path))).toBe(false)
  expect(c.sweepPending()).toBe(0)
})

test("a login saved through a store of its own lands in office/connections/auth.json, 0600 in a 0700 folder", async () => {
  const office = officeDir()
  const c = new Connections(office)
  const pending = await PendingLogin.create(anthropic(), OFFICE, c.ensureDir())
  // It waits in a folder of its own inside the connections folder, which shells are kept out of.
  expect(path.dirname(path.dirname(pending.store.path))).toBe(c.dir)
  expect(mode(path.dirname(pending.store.path))).toBe(0o700)
  expect(await c.addFrom(pending, { name: OFFICE, replace: true })).toBe(OFFICE)
  pending.remove()
  expect(fs.existsSync(path.dirname(pending.store.path))).toBe(false)
  expect(c.store.path).toBe(storePath(office))
  expect(storePath(office)).toBe(path.join(office, "connections", "auth.json"))
  expect(mode(path.join(office, "connections"))).toBe(0o700)
  expect(mode(storePath(office))).toBe(0o600)
  expect(await c.names()).toEqual([OFFICE])
  // The first saved is the default.
  expect(await c.default()).toBe(OFFICE)
  expect(await c.info(OFFICE)).toEqual({
    name: OFFICE,
    provider: "anthropic",
    method: "api_key",
    model: "claude-x",
    default: true,
  })
})

test("a login Yian refuses is a ProviderError that names no value", async () => {
  const c = new Connections(officeDir())
  const login = openai(SENTINEL, "m", "http://far.example/v1")
  const error = await raised(() => PendingLogin.create(login, "custom", c.ensureDir()))
  expect(error).toBeInstanceOf(ProviderError)
  expect(String(error)).not.toContain(SENTINEL)
  // Its folder goes with it.
  expect(fs.readdirSync(c.dir)).toEqual([])
})

test("names list office first, then the rest sorted; a new one takes the first free name", async () => {
  const c = new Connections(officeDir())
  await save(c, "openai", openai())
  await save(c, OFFICE, anthropic(), { replace: true })
  expect(await save(c, "openai", openai(OTHER_KEY))).toBe("openai-2")
  expect(await save(c, "chatgpt", chatgpt())).toBe("chatgpt")
  expect(await c.names()).toEqual([OFFICE, "chatgpt", "openai", "openai-2"])
  // The first saved stays the default.
  expect(await c.default()).toBe("openai")
  const [infos, defaultName] = await c.infos()
  expect(defaultName).toBe("openai")
  expect(infos.map((i) => [i.name, i.provider, i.method, i.default])).toEqual([
    [OFFICE, "anthropic", "api_key", false],
    ["chatgpt", "chatgpt", "subscription", false],
    ["openai", "openai", "api_key", true],
    ["openai-2", "openai", "api_key", false],
  ])
})

test("the store's default is the office's, and a chat on a removed connection moves to it on its own model", async () => {
  const c = new Connections(officeDir())
  await save(c, OFFICE, anthropic(), { replace: true })
  await save(c, "second", openai())
  await c.setDefault("second")
  expect(await c.default()).toBe("second")
  expect(await c.choice("second", "gpt-x")).toEqual(["second", "gpt-x", false])
  expect(await c.choice(null, "claude-y")).toEqual([OFFICE, "claude-y", false])
  await c.setDefault(OFFICE)
  await c.remove("second")
  expect(await c.choice("second", "gpt-x")).toEqual([OFFICE, null, true])
  expect(await raised(() => c.setDefault("second"))).toBeInstanceOf(ConnectionGone)
  expect(await raised(() => c.setDefault("Bad Name"))).toBeInstanceOf(BadConnectionName)
})

test("an office with no connection saved has the default office, which isn't there", async () => {
  const c = new Connections(officeDir())
  expect(await c.names()).toEqual([])
  expect(await c.default()).toBe(OFFICE)
  expect(await raised(() => c.resolve(OFFICE, null))).toBeInstanceOf(ConnectionGone)
  // Reading creates nothing.
  expect(fs.existsSync(c.dir)).toBe(false)
})

test("office is replaced in place, by another provider too, and stays the default", async () => {
  const c = new Connections(officeDir())
  await save(c, OFFICE, anthropic(), { replace: true })
  await save(c, "second", openai())
  const first = (await c.get(OFFICE)).id
  // The same login with a new key keeps its id.
  await save(c, OFFICE, anthropic(OTHER_KEY), { replace: true })
  expect((await c.get(OFFICE)).id).toBe(first)
  expect(runSecrets(await c.resolve(OFFICE, null))).toContain(OTHER_KEY)
  await save(c, OFFICE, openai(), { replace: true })
  expect(await c.info(OFFICE)).toMatchObject({ provider: "openai", default: true })
  expect((await c.get(OFFICE)).id).not.toBe(first)
})

test("office can't be removed, a bad name is refused, and remove drops the login and its prices", async () => {
  const c = new Connections(officeDir())
  await save(c, OFFICE, anthropic(), { replace: true })
  await save(c, "second", openai(OTHER_KEY), { prices: { "gpt-5.5": { input: 1, output: 2 } } })
  const id = (await c.get("second")).id
  expect(await raised(() => c.remove(OFFICE))).toBeInstanceOf(RangeError)
  expect(await raised(() => c.remove("Bad"))).toBeInstanceOf(BadConnectionName)
  expect(await raised(() => c.remove("third"))).toBeInstanceOf(ConnectionGone)
  expect(fs.readFileSync(path.join(c.dir, "prices.json"), "utf8")).toContain(id)
  await c.remove("second")
  expect(await c.names()).toEqual([OFFICE])
  expect(fs.readFileSync(c.store.path, "utf8")).not.toContain(OTHER_KEY)
  expect(fs.readFileSync(path.join(c.dir, "prices.json"), "utf8")).not.toContain(id)
  // A name removed may be used again: the new login has another id.
  await save(c, "second", openai(OTHER_KEY))
  expect((await c.get("second")).id).not.toBe(id)
})

test("resolve names the connection, its provider and model in llm_config, and holds no credential", async () => {
  const c = new Connections(officeDir())
  await save(c, OFFICE, anthropic(), { replace: true })
  const provider = await c.resolve(OFFICE, null)
  expect(provider.llm_config).toEqual({ connection: OFFICE, provider: "anthropic", model: "claude-x" })
  expect(provider.store).toBe(c.store.path)
  expect(provider.id).toBe((await c.get(OFFICE)).id)
  expect(provider.method).toBe("api_key")
  expect(provider.env).toEqual({})
  expect((await c.resolve(null, "claude-y")).llm_config).toMatchObject({ model: "claude-y" })
  expect(JSON.stringify(provider)).not.toContain(SENTINEL)
  expect(inspect(provider)).not.toContain(SENTINEL)
  expect(runSecrets(provider)).toEqual([SENTINEL])
})

test("a run on an OpenAI connection asks for a reasoning summary, on its key, Azure or a subscription", async () => {
  const c = new Connections(officeDir())
  await save(c, OFFICE, anthropic(), { replace: true })
  await save(c, "second", openai())
  await save(c, "azure", openai(SENTINEL, "my-deployment", azureBaseUrl("res")))
  await save(c, "chatgpt", chatgpt())
  expect((await c.resolve("second", null)).llm_config).toEqual({
    connection: "second",
    provider: "openai",
    model: "gpt-5.5",
    ...summarized(),
  })
  expect((await c.resolve("azure", null)).llm_config).toMatchObject({ model: "my-deployment", ...summarized() })
  expect((await c.resolve("chatgpt", "gpt-5.4")).llm_config).toMatchObject({ model: "gpt-5.4", ...summarized() })
  expect((await c.resolve(OFFICE, null)).llm_config).toEqual({
    connection: OFFICE,
    provider: "anthropic",
    model: "claude-x",
  })
})

test("models.json turns reasoning summaries off, read at each resolve, and one that can't be read is logged once", async () => {
  const { lines, log } = logs()
  const office = officeDir()
  const c = new Connections(office, { log })
  await save(c, "second", openai())
  const asked = await c.resolve("second", null)
  fs.writeFileSync(path.join(office, "models.json"), JSON.stringify({ reasoning_summaries: false }))
  const plain = await c.resolve("second", null)
  expect(plain.llm_config).toEqual({ connection: "second", provider: "openai", model: "gpt-5.5" })
  // The setting is part of the config a run is told.
  expect(configHash(plain)).not.toBe(configHash(asked))
  fs.writeFileSync(path.join(office, "models.json"), "{reasoning_summaries: false")
  await c.resolve("second", null)
  await c.resolve("second", null)
  expect(lines).toEqual([
    `reasoning summaries are off until it's fixed: ${path.join(office, "models.json")}: not valid JSON`,
  ])
})

test("the summary record knows a model by its login, the same in the store it was checked in and once saved", async () => {
  const c = new Connections(officeDir())
  const pending = await PendingLogin.create(openai(SENTINEL, "gpt-4.1"), "check", c.ensureDir())
  const checked = pending.provider().llm_config!
  expect(c.asksSummary(checked, pending.store.path)).toBe(true)
  await c.refuseSummaries(checked, pending.store.path)
  expect(c.knowsSummary(checked, pending.store.path)).toBe(true)
  await c.addFrom(pending, { name: "second" })
  pending.remove()
  await save(c, "third", openai(OTHER_KEY, "gpt-4.1"))
  // Saved, it asks for none; the same model on another key still asks, as does another model.
  expect((await c.resolve("second", null)).llm_config).toEqual({
    connection: "second",
    provider: "openai",
    model: "gpt-4.1",
  })
  expect((await c.resolve("third", null)).llm_config).toMatchObject(summarized())
  expect((await c.resolve("second", "gpt-5.5")).llm_config).toMatchObject(summarized())
  const file = path.join(c.dir, "_summaries.json")
  expect(mode(file)).toBe(0o600)
  const text = fs.readFileSync(file, "utf8")
  expect(text).not.toContain(SENTINEL)
  expect(text).not.toContain("gpt-4.1")
  // Only an OpenAI model is ever asked, so only one is ever unknown.
  expect(c.knowsSummary({ provider: "anthropic", model: "m" })).toBe(true)
})

test("a garbled summary record asks for summaries again, logged once, and the next refusal replaces it", async () => {
  const { lines, log } = logs()
  const c = new Connections(officeDir(), { log })
  await save(c, "second", openai(SENTINEL, "gpt-4.1"))
  const own = (await c.resolve("second", null)).llm_config!
  await writePrivate(path.join(c.dir, "_summaries.json"), "[1, 2")
  expect(c.asksSummary(own)).toBe(true)
  expect(c.asksSummary(own)).toBe(true)
  expect(lines).toEqual([
    `${path.join(c.dir, "_summaries.json")} can't be read; asking every model for reasoning summaries`,
  ])
  await c.refuseSummaries(own)
  expect(c.asksSummary(own)).toBe(false)
})

test("a connection's own prices are kept by its id, over models.dev's for its provider", async () => {
  const office = officeDir()
  writeCatalog(office, { anthropic: { "claude-x": { input: 2, output: 10 }, "claude-y": { input: 1, output: 5 } } })
  const c = new Connections(office)
  await save(c, OFFICE, anthropic(), { replace: true, prices: { "claude-x": { input: 7, output: 9 } } })
  expect(await c.capPrices(OFFICE)).toEqual({
    subscription: false,
    prices: { "claude-x": { input: 7, output: 9 }, "claude-y": { input: 1, output: 5 } },
  })
  expect((await c.resolve(OFFICE, null)).prices).toEqual({ "claude-x": { input: 7, output: 9 } })
  const file = JSON.parse(fs.readFileSync(path.join(c.dir, "prices.json"), "utf8"))
  expect(file).toEqual({ [(await c.get(OFFICE)).id]: { "claude-x": { input: 7, output: 9 } } })
  // Saved again without prices, it has none of its own.
  await save(c, OFFICE, anthropic(), { replace: true })
  expect((await c.capPrices(OFFICE)).prices["claude-x"]).toEqual({ input: 2, output: 10 })
})

test("a subscription is priced from models.dev's openai prices, under the keys' lists and its own", async () => {
  const office = officeDir()
  writeCatalog(office, {
    openai: {
      "gpt-5.5": { input: 5, output: 30, cache_read: 0.5 },
      "gpt-x": { input: 1, output: 1 },
      "gpt-y": { input: 1, output: 1 },
    },
  })
  const c = new Connections(office)
  await save(c, OFFICE, openai(), { replace: true, prices: { "gpt-x": { input: 3, output: 3 } } })
  await save(c, "chatgpt", chatgpt(), { prices: { "gpt-y": { input: 9, output: 9 } } })
  expect(await c.capPrices("chatgpt")).toEqual({
    subscription: true,
    prices: {
      "gpt-5.5": { input: 5, output: 30, cache_read: 0.5 },
      "gpt-x": { input: 3, output: 3 },
      "gpt-y": { input: 9, output: 9 },
    },
  })
})

test("a subscription's prices read the connections once, so one removed meanwhile still counts as it was", async () => {
  const office = officeDir()
  writeCatalog(office, { openai: { "gpt-x": { input: 1, output: 1 } } })
  const c = new Connections(office)
  await save(c, OFFICE, openai(), { replace: true })
  await save(c, "second", openai(), { prices: { "gpt-x": { input: 3, output: 3 } } })
  await save(c, "chatgpt", chatgpt())
  const { id } = await c.get("chatgpt")
  // Every read after the first finds second removed, as another process may remove it between two reads.
  const list = c.store.list.bind(c.store)
  let reads = 0
  c.store.list = () => (reads++ === 0 ? list() : list().filter((saved) => saved.name !== "second"))
  expect(c.callPrices(id)).toEqual({ subscription: true, prices: { "gpt-x": { input: 3, output: 3 } } })
})

test("a call is priced by the id of the connection it ran on, until no connection has that id", async () => {
  const office = officeDir()
  writeCatalog(office, {
    anthropic: { "claude-x": { input: 2, output: 10 } },
    openai: { "gpt-5.5": { input: 5, output: 30 } },
  })
  const c = new Connections(office)
  await save(c, OFFICE, anthropic(), { replace: true, prices: { "claude-x": { input: 7, output: 9 } } })
  await save(c, "second", anthropic())
  await save(c, "chatgpt", chatgpt())
  expect(c.callPrices((await c.get(OFFICE)).id)).toEqual(await c.capPrices(OFFICE))
  expect(c.callPrices((await c.get("chatgpt")).id)).toEqual(await c.capPrices("chatgpt"))
  const { id } = await c.get("second")
  expect(c.callPrices(id)).toEqual(await c.capPrices("second"))
  // Removed, then added again under its name, it is another connection: the old id prices nothing.
  await c.remove("second")
  expect(c.callPrices(id)).toBeNull()
  await save(c, "second", anthropic())
  expect(c.callPrices(id)).toBeNull()
  expect(c.callPrices("no-such-id")).toBeNull()
  // models.dev's prices for a provider, which a call on a connection no longer here counts at.
  expect(c.catalogPrices("openai")).toEqual({ "gpt-5.5": { input: 5, output: 30 } })
  expect(c.catalogPrices("no-such-provider")).toEqual({})
})

test("a prices file that can't be read gives no own prices, logged once", async () => {
  const { lines, log } = logs()
  const office = officeDir()
  writeCatalog(office, { anthropic: { "claude-x": { input: 2, output: 10 } } })
  const c = new Connections(office, { log })
  await save(c, OFFICE, anthropic(), { replace: true })
  await writePrivate(path.join(c.dir, "prices.json"), "{")
  expect((await c.capPrices(OFFICE)).prices).toEqual({ "claude-x": { input: 2, output: 10 } })
  await c.resolve(OFFICE, null)
  expect(lines).toEqual([`${path.join(c.dir, "prices.json")} can't be read; the connections have no own prices`])
})

test("a run's config hash keys on the connection's id: a new key keeps it, the login added again under its name doesn't", async () => {
  const c = new Connections(officeDir())
  await save(c, "second", openai())
  const before = await c.resolve("second", null)
  const record = runRecord("second", null, before)
  expect(JSON.stringify(record)).not.toContain(SENTINEL)
  await save(c, "second", openai(OTHER_KEY), { replace: true })
  const rotated = await c.resolve("second", null)
  expect(configHash(rotated)).toBe(configHash(before))
  await c.remove("second")
  await save(c, "second", openai())
  const again = await c.resolve("second", null)
  expect(configHash(again)).not.toBe(configHash(before))
})

test("a store that can't be read is a ProviderError", async () => {
  const c = new Connections(officeDir())
  await save(c, "second", openai())
  fs.chmodSync(c.store.path, 0o644)
  expect(await raised(() => c.names())).toBeInstanceOf(ProviderError)
})

test("a subscription's secrets are its tokens, read now, and the old ones are kept", async () => {
  const c = new Connections(officeDir())
  await save(c, "chatgpt", chatgpt(1))
  const provider = await c.resolve("chatgpt", null)
  expect(provider.method).toBe("subscription")
  expect(runSecrets(provider)).toContain("access-1-0123456789")
  await save(c, "chatgpt", chatgpt(2), { replace: true })
  const secrets = runSecrets(await c.resolve("chatgpt", null))
  expect(secrets).toContain("access-1-0123456789")
  expect(secrets).toContain("access-2-0123456789")
  // A provider with no store has none.
  expect(runSecrets(Provider.parse({ llm_config: { provider: "vllm", model: "m" } }))).toEqual([])
})

test("a chat run's secrets are those of every connection in its store, since it may call any of them", async () => {
  const c = new Connections(officeDir())
  await save(c, "second", openai())
  await save(c, "third", openai(OTHER_KEY))
  const secrets = storeSecrets(await c.resolve("second", null))
  expect(secrets).toContain(SENTINEL)
  expect(secrets).toContain(OTHER_KEY)
  // One that names no store has none; one whose store can't be read has its own, as `runSecrets` reads them.
  expect(storeSecrets(Provider.parse({ llm_config: { provider: "vllm", model: "m" } }))).toEqual([])
  const provider = await c.resolve("third", null)
  fs.chmodSync(c.store.path, 0o644)
  expect(storeSecrets(provider)).toContain(OTHER_KEY)
})

test("a chat run's secrets are every value of every connection it may use, a credential header's too", async () => {
  const c = new Connections(officeDir())
  // A header the store allows that carries a credential, which the store can't tell from any other header.
  const header = "helicone-credential-0123"
  await save(c, "second", { ...openai(OTHER_KEY), credentials: new ApiKeyCredentials(OTHER_KEY, { "Helicone-Auth": header }) })
  await save(c, "chatgpt", chatgpt(1))
  await save(c, "third", openai())
  const secrets = storeSecrets(await c.resolve("third", null))
  expect(secrets).toEqual(
    expect.arrayContaining([SENTINEL, OTHER_KEY, header, "access-1-0123456789", "refresh-1-0123456789", "account-0123456789"]),
  )
  // A thread's run uses its own connection alone: another's header is none of its secrets.
  expect(runSecrets(await c.resolve("third", null))).not.toContain(header)
  expect(runSecrets(await c.resolve("second", null))).toContain(header)
})

test("a chat run's secrets keep those of connections removed or added again since, and all of them when the store can't be read", async () => {
  const c = new Connections(officeDir())
  await save(c, "second", openai())
  await save(c, "third", openai(OTHER_KEY))
  await save(c, "fourth", anthropic("sk-ant-fourth-0a1b2c3d4e5f"))
  const provider = await c.resolve("second", null)
  expect(storeSecrets(provider)).toContain(OTHER_KEY)
  await c.remove("third")
  await c.remove("fourth")
  await save(c, "fourth", anthropic("sk-ant-fourth-again-9f8e7d6c"))
  const after = storeSecrets(provider)
  expect(after).toEqual(expect.arrayContaining([SENTINEL, OTHER_KEY, "sk-ant-fourth-0a1b2c3d4e5f", "sk-ant-fourth-again-9f8e7d6c"]))
  fs.chmodSync(c.store.path, 0o644)
  expect(storeSecrets(provider)).toEqual(expect.arrayContaining(after))
})

test("a run gets the store and only its own connection, and one that calls no model gets none", async () => {
  const c = new Connections(officeDir())
  await save(c, OFFICE, anthropic(), { replace: true })
  await save(c, "second", openai())
  expect(runConnections(await c.resolve(OFFICE, null))).toEqual({ connections: c.store.path, allowConnections: [OFFICE] })
  expect(runConnections(await c.resolve("second", null))).toEqual({
    connections: c.store.path,
    allowConnections: ["second"],
  })
  expect(runConnections(Provider.parse({}))).toEqual({ connections: false, allowConnections: [] })
})

test("labels", () => {
  expect(connectionLabel({ provider: "openai", endpoint: "https://api.openai.com/v1" })).toBe("openai")
  expect(connectionLabel({ provider: "openai", endpoint: azureBaseUrl("res") })).toBe("azure")
  expect(connectionLabel({ provider: "openai", endpoint: "https://gw.example/v1" })).toBe("custom")
  const subscription = { provider: "openai", endpoint: "https://chatgpt.com/backend-api/codex", method: "subscription" as const }
  expect(connectionLabel(subscription)).toBe("chatgpt")
  expect(connectionLabel({ provider: "vllm", endpoint: "http://localhost:8000/v1" })).toBe("vllm")
  expect(commercialAzure(azureBaseUrl("res"))).toBe(true)
  expect(commercialAzure("https://res.openai.azure.us/openai/v1/")).toBe(false)
})

test("azure base url", () => {
  expect(azureBaseUrl("res")).toBe("https://res.openai.azure.com/openai/v1/")
  expect(azureBaseUrl("https://res.openai.azure.com/")).toBe("https://res.openai.azure.com/openai/v1/")
  expect(azureBaseUrl("https://res.openai.azure.com/openai/v1")).toBe("https://res.openai.azure.com/openai/v1/")
})
