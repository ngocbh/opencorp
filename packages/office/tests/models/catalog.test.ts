/** models.dev's price catalog: the bundled snapshot, the office's cache of it, and the daily refresh. */
import fs from "node:fs"
import path from "node:path"
import { expect, test } from "bun:test"
import {
  CATALOG_FILE,
  type Catalog,
  catalogFrom,
  MODELS_DEV_URL,
  PriceCatalog,
  type PriceCatalogOptions,
} from "../../src/models/catalog.ts"
import { tempDir } from "../helpers.ts"

const SONNET = { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 }

/** A private `office` folder under a temp folder. */
function officeDir(): string {
  const office = path.join(tempDir(), "office")
  fs.mkdirSync(office, { mode: 0o700 })
  return office
}

/** models.dev's api.json listing `models` under provider `provider`, each `{ cost }` or a model with no cost. */
function api(provider: string, models: Record<string, unknown>): unknown {
  const listed = Object.fromEntries(Object.entries(models).map(([id, cost]) => [id, { id, name: id, cost }]))
  return { [provider]: { id: provider, name: provider, models: listed } }
}

/** `count` anthropic models priced $1/$2, as models.dev lists them. */
function anthropicModels(count: number): unknown {
  const models: Record<string, unknown> = {}
  for (let i = 0; i < count; i++) models[`claude-${i}`] = { input: 1, output: 2 }
  return api("anthropic", models)
}

/** Writes `catalog` as the office's cache, with `etag`. */
function writeCache(office: string, catalog: Catalog, etag: string | null = '"old"'): void {
  const file = { etag, fetched_at: "2026-12-01T00:00:00.000Z", ...catalog }
  fs.writeFileSync(path.join(office, CATALOG_FILE), JSON.stringify(file), { mode: 0o600 })
}

function readCache(office: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(office, CATALOG_FILE), "utf8")) as Record<string, unknown>
}

type Call = { url: string; headers: Headers }

/** A fetch that records each request and answers with `respond`'s response. */
function fakeFetch(respond: () => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  const fake = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) })
    return respond()
  }
  return { fetch: fake as typeof fetch, calls }
}

function json(body: unknown, etag?: string): Response {
  return new Response(JSON.stringify(body), { headers: etag ? { etag } : {} })
}

function catalog(office: string, options: PriceCatalogOptions = {}): PriceCatalog {
  return new PriceCatalog(office, { log: () => {}, now: () => "2026-12-09T00:00:00.000Z", ...options })
}

test("with no cache file a provider is priced from the bundled snapshot", () => {
  expect(catalog(officeDir()).prices("anthropic")["claude-sonnet-5-5"]).toEqual(SONNET)
})

test("yian's provider names look up models.dev's", () => {
  const office = officeDir()
  writeCache(office, { providers: { alibaba: { "qwen-max": { input: 1, output: 4 } }, zai: { "glm-5": { input: 3, output: 6 } } } })
  const c = catalog(office)
  expect(c.prices("qwen")).toEqual({ "qwen-max": { input: 1, output: 4 } })
  expect(c.prices("glm")).toEqual({ "glm-5": { input: 3, output: 6 } })
})

test("a provider models.dev has no counterpart for, or no provider, has no catalog prices", () => {
  const c = catalog(officeDir())
  expect(c.prices("ollama")).toEqual({})
  expect(c.prices("vllm")).toEqual({})
  expect(c.prices(undefined)).toEqual({})
  expect(c.prices("constructor")).toEqual({})
})

test("the office's cache file beats the snapshot", () => {
  const office = officeDir()
  writeCache(office, { providers: { anthropic: { "claude-sonnet-5-5": { input: 3, output: 15 } } } })
  expect(catalog(office).prices("anthropic")).toEqual({ "claude-sonnet-5-5": { input: 3, output: 15 } })
})

test("a cache file written after the first lookup is read on the next", () => {
  const office = officeDir()
  const c = catalog(office)
  expect(c.prices("anthropic")["claude-sonnet-5-5"]).toEqual(SONNET)
  writeCache(office, { providers: { anthropic: { "claude-x": { input: 3, output: 15 } } } })
  expect(c.prices("anthropic")).toEqual({ "claude-x": { input: 3, output: 15 } })
})

test("a broken cache file is ignored for the snapshot and logged once", () => {
  const office = officeDir()
  fs.writeFileSync(path.join(office, CATALOG_FILE), "{not json", { mode: 0o600 })
  const lines: string[] = []
  const c = catalog(office, { log: (line) => lines.push(line) })
  expect(c.prices("anthropic")["claude-sonnet-5-5"]).toEqual(SONNET)
  expect(c.prices("anthropic")["claude-sonnet-5-5"]).toEqual(SONNET)
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain(CATALOG_FILE)
})

test("a cache file with a negative price is ignored for the snapshot", () => {
  const office = officeDir()
  writeCache(office, { providers: { anthropic: { "claude-sonnet-5-5": { input: -1, output: 15 } } } })
  expect(catalog(office).prices("anthropic")["claude-sonnet-5-5"]).toEqual(SONNET)
})

test("catalogFrom keeps the mapped providers' four rates and drops models with no cost", () => {
  const data = {
    ...(api("anthropic", {
      "claude-a": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, reasoning: 10, tiers: [] },
      "claude-free-text": undefined,
      "claude-bad": { input: "2", output: 10 },
    }) as object),
    ...(api("openai-codex", { "gpt-5.5": { input: 0, output: 0 } }) as object),
  }
  expect(catalogFrom(data)).toEqual({
    providers: { anthropic: { "claude-a": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 } } },
  })
})

test("a refresh writes models.dev's prices and ETag to the cache file", async () => {
  const office = officeDir()
  const { fetch, calls } = fakeFetch(() => json(api("anthropic", { "claude-sonnet-5-5": SONNET, "claude-y": { input: 1, output: 3 } }), '"v2"'))
  writeCache(office, { providers: { anthropic: { "claude-sonnet-5-5": { input: 3, output: 15 } } } }, null)
  const c = catalog(office, { fetch })
  await c.refresh()
  expect(calls.map((call) => call.url)).toEqual([MODELS_DEV_URL])
  expect(readCache(office)).toEqual({
    etag: '"v2"',
    fetched_at: "2026-12-09T00:00:00.000Z",
    providers: { anthropic: { "claude-sonnet-5-5": SONNET, "claude-y": { input: 1, output: 3 } } },
  })
  expect(c.prices("anthropic")["claude-y"]).toEqual({ input: 1, output: 3 })
})

test("a refresh asks with the stored ETag", async () => {
  const office = officeDir()
  writeCache(office, { providers: { anthropic: { "claude-x": { input: 3, output: 15 } } } }, '"abc"')
  const { fetch, calls } = fakeFetch(() => new Response(null, { status: 304 }))
  await catalog(office, { fetch }).refresh()
  expect(calls).toHaveLength(1)
  expect(calls[0]!.headers.get("if-none-match")).toBe('"abc"')
})

test("a refresh with no cache file asks without an ETag", async () => {
  const { fetch, calls } = fakeFetch(() => json(anthropicModels(1000)))
  await catalog(officeDir(), { fetch }).refresh()
  expect(calls[0]!.headers.has("if-none-match")).toBe(false)
})

test("a 304 keeps the cache file's prices and only moves fetched_at", async () => {
  const office = officeDir()
  const providers = { anthropic: { "claude-x": { input: 3, output: 15 } } }
  writeCache(office, { providers }, '"abc"')
  const { fetch } = fakeFetch(() => new Response(null, { status: 304 }))
  await catalog(office, { fetch }).refresh()
  expect(readCache(office)).toEqual({ etag: '"abc"', fetched_at: "2026-12-09T00:00:00.000Z", providers })
})

test("a refresh that fails, errs, or isn't JSON keeps the cache file", async () => {
  const answers: (() => Response | Promise<Response>)[] = [
    () => Promise.reject(new TypeError("fetch failed")),
    () => new Response("down", { status: 503 }),
    () => new Response("<html>"),
  ]
  for (const respond of answers) {
    const office = officeDir()
    writeCache(office, { providers: { anthropic: { "claude-x": { input: 3, output: 15 } } } })
    const before = fs.readFileSync(path.join(office, CATALOG_FILE), "utf8")
    const { fetch } = fakeFetch(respond)
    const lines: string[] = []
    await catalog(office, { fetch, log: (line) => lines.push(line) }).refresh()
    expect(fs.readFileSync(path.join(office, CATALOG_FILE), "utf8")).toBe(before)
    expect(lines).toHaveLength(1)
  }
})

test("a refresh that outlasts its timeout keeps the cache file", async () => {
  const office = officeDir()
  writeCache(office, { providers: { anthropic: { "claude-x": { input: 3, output: 15 } } } })
  const before = fs.readFileSync(path.join(office, CATALOG_FILE), "utf8")
  const hang: typeof fetch = ((_: unknown, init?: RequestInit) =>
    new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))) as typeof fetch
  await catalog(office, { fetch: hang, timeoutMs: 10 }).refresh()
  expect(fs.readFileSync(path.join(office, CATALOG_FILE), "utf8")).toBe(before)
})

test("a refresh with no models keeps the cache file", async () => {
  const office = officeDir()
  writeCache(office, { providers: { anthropic: { "claude-x": { input: 3, output: 15 } } } })
  const before = fs.readFileSync(path.join(office, CATALOG_FILE), "utf8")
  const { fetch } = fakeFetch(() => json(api("some-other-provider", { m: { input: 1, output: 1 } })))
  await catalog(office, { fetch }).refresh()
  expect(fs.readFileSync(path.join(office, CATALOG_FILE), "utf8")).toBe(before)
})

test("a refresh with fewer than half the cache file's models keeps it", async () => {
  const office = officeDir()
  const old: Record<string, { input: number; output: number }> = {}
  for (let i = 0; i < 10; i++) old[`claude-${i}`] = { input: 3, output: 15 }
  writeCache(office, { providers: { anthropic: old } })
  const before = fs.readFileSync(path.join(office, CATALOG_FILE), "utf8")
  const { fetch } = fakeFetch(() => json(anthropicModels(4)))
  await catalog(office, { fetch }).refresh()
  expect(fs.readFileSync(path.join(office, CATALOG_FILE), "utf8")).toBe(before)
  // Half is enough.
  const { fetch: half } = fakeFetch(() => json(anthropicModels(5)))
  await catalog(office, { fetch: half }).refresh()
  expect(Object.keys(catalog(office).prices("anthropic"))).toHaveLength(5)
})

test("with no cache file a refresh needs half the snapshot's models", async () => {
  const office = officeDir()
  const { fetch } = fakeFetch(() => json(anthropicModels(3)))
  await catalog(office, { fetch }).refresh()
  expect(fs.existsSync(path.join(office, CATALOG_FILE))).toBe(false)
})

test("with fetching off, start fetches nothing and the snapshot still prices", async () => {
  const office = officeDir()
  const { fetch, calls } = fakeFetch(() => json(anthropicModels(1000)))
  const c = catalog(office, { fetch, fetching: false })
  c.start()
  await c.refresh()
  c.stop()
  expect(calls).toHaveLength(0)
  expect(c.prices("anthropic")["claude-sonnet-5-5"]).toEqual(SONNET)
})

test("start refreshes at once, and stop ends the refreshes", async () => {
  const office = officeDir()
  const { fetch, calls } = fakeFetch(() => json(anthropicModels(1000)))
  const c = catalog(office, { fetch, refreshMs: 20 })
  c.start()
  await c.refresh()
  expect(calls.length).toBeGreaterThanOrEqual(1)
  expect(Object.keys(c.prices("anthropic"))).toHaveLength(1000)
  await Bun.sleep(70)
  c.stop()
  const seen = calls.length
  expect(seen).toBeGreaterThanOrEqual(2)
  await Bun.sleep(60)
  expect(calls.length).toBe(seen)
})
