/** models.dev's model prices: the snapshot the office ships, and the office's cache of models.dev, refreshed daily. */
import path from "node:path"
import { now as stamp } from "@opencorp/protocol"
import { z } from "zod"
import { readRegular } from "../util/files.ts"
import { replaceFile } from "../util/private_files.ts"
import snapshot from "./catalog.json" with { type: "json" }
import { type Price, priceSchema } from "./provider.ts"

/** The catalog models.dev publishes: every provider it lists, and each model's prices. */
export const MODELS_DEV_URL = "https://models.dev/api.json"

/** The office's cache of models.dev's prices, in office/. */
export const CATALOG_FILE = "prices.json"

/** How often the running office asks models.dev again, in ms. */
export const REFRESH_MS = 24 * 60 * 60 * 1000

/** How long one ask may take, its body included, in ms. */
export const FETCH_TIMEOUT_MS = 60_000

/** The largest cache file read: the whole of api.json is about 7 MB, and the cache keeps a small part of it. */
const MAX_FILE_BYTES = 16 * 1024 * 1024

/** Yian's provider names (`llm_config.provider`), mapped to models.dev's; vllm and ollama have none. */
export const MODELS_DEV_PROVIDER: Readonly<Record<string, string>> = Object.freeze({
  openai: "openai",
  xai: "xai",
  deepseek: "deepseek",
  qwen: "alibaba",
  "qwen-cn": "alibaba-cn",
  glm: "zai",
  "glm-cn": "zhipuai",
  minimax: "minimax",
  "minimax-cn": "minimax-cn",
  openrouter: "openrouter",
  anthropic: "anthropic",
  google: "google",
  azure: "azure",
})

const catalogSchema = z.object({
  providers: z.record(z.string(), z.record(z.string(), priceSchema)),
})

const cacheSchema = catalogSchema.extend({
  etag: z.string().nullable().default(null),
  fetched_at: z.string().nullable().default(null),
})

/** Prices by models.dev provider id, then model id. */
export type Catalog = z.output<typeof catalogSchema>

type CacheFile = z.output<typeof cacheSchema>

const SNAPSHOT: Catalog = snapshot

const RATES = ["input", "output", "cache_read", "cache_write"] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

/** The prices in models.dev's api.json `data` of the providers yian maps to: each model's four rates, keys sorted.
 *  A model with no input or output rate is left out. */
export function catalogFrom(data: unknown): Catalog {
  const providers: Record<string, Record<string, Price>> = {}
  if (!isRecord(data)) return { providers }
  for (const id of [...new Set(Object.values(MODELS_DEV_PROVIDER))].sort()) {
    const models = isRecord(data[id]) ? data[id].models : undefined
    if (!Object.hasOwn(data, id) || !isRecord(models)) continue
    const priced: [string, Price][] = []
    for (const model of Object.keys(models).sort()) {
      const cost = isRecord(models[model]) ? models[model].cost : undefined
      if (!isRecord(cost) || !isRate(cost.input) || !isRate(cost.output)) continue
      const price = Object.fromEntries(RATES.flatMap((rate) => (isRate(cost[rate]) ? [[rate, cost[rate]]] : [])))
      priced.push([model, price as Price])
    }
    // fromEntries, so a model named `__proto__` is a model, not the object's prototype.
    if (priced.length > 0) providers[id] = Object.fromEntries(priced)
  }
  return { providers }
}

/** `catalog` as JSON, after `head`'s fields: one model a line, so a changed price is a one-line diff. */
export function catalogText(catalog: Catalog, head: Record<string, unknown> = {}): string {
  const lines = Object.entries(head).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},`)
  const providers = Object.entries(catalog.providers).map(([id, models]) => {
    const rows = Object.entries(models).map(([model, price]) => {
      const sorted = Object.fromEntries(Object.entries(price).sort(([a], [b]) => (a < b ? -1 : 1)))
      return `      ${JSON.stringify(model)}: ${JSON.stringify(sorted)}`
    })
    return `    ${JSON.stringify(id)}: {\n${rows.join(",\n")}\n    }`
  })
  return `{\n${lines.join("\n")}${lines.length ? "\n" : ""}  "providers": {\n${providers.join(",\n")}\n  }\n}\n`
}

function modelCount(catalog: Catalog): number {
  return Object.values(catalog.providers).reduce((sum, models) => sum + Object.keys(models).length, 0)
}

export interface PriceCatalogOptions {
  /** Where log lines go (default `console.error`). */
  log?: (line: string) => void
  /** Whether `start` asks models.dev (default true). Off, the cache file and the snapshot still price. */
  fetching?: boolean
  /** How models.dev is asked (default the global `fetch`). */
  fetch?: typeof fetch
  /** The time `fetched_at` records (default `now`). */
  now?: () => string
  /** How often `start` asks again, in ms (default `REFRESH_MS`). */
  refreshMs?: number
  /** How long one ask may take, in ms (default `FETCH_TIMEOUT_MS`). */
  timeoutMs?: number
}

/**
 * models.dev's prices for the office in `office`: office/prices.json when it holds a catalog, else the snapshot the
 * office ships. A lookup reads only the disk. Only `start` and `refresh` ask models.dev, with a plain GET.
 */
export class PriceCatalog {
  readonly file: string
  readonly #log: (line: string) => void
  /** Whether `start` and `refresh` ask models.dev. */
  readonly fetching: boolean
  readonly #fetch: typeof fetch
  readonly #now: () => string
  readonly #refreshMs: number
  readonly #timeoutMs: number
  readonly #abort = new AbortController()
  #timer: ReturnType<typeof setInterval> | undefined
  #refreshing: Promise<void> | undefined
  /** The cache file last read, and the bytes it was read from. */
  #read: { bytes: Buffer; cache: CacheFile } | undefined
  /** The problem with the cache file last logged, so each is logged once. */
  #problem: string | null = null

  constructor(office: string, options: PriceCatalogOptions = {}) {
    this.file = path.join(office, CATALOG_FILE)
    this.#log = options.log ?? console.error
    this.fetching = options.fetching ?? true
    this.#fetch = options.fetch ?? fetch
    this.#now = options.now ?? stamp
    this.#refreshMs = options.refreshMs ?? REFRESH_MS
    this.#timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS
  }

  /** The prices models.dev lists for yian provider `provider`, by model; none for a provider it has no counterpart
   *  for. */
  prices(provider: unknown): Record<string, Price> {
    if (typeof provider !== "string" || !Object.hasOwn(MODELS_DEV_PROVIDER, provider)) return {}
    const providers = (this.#cache()?.providers ?? SNAPSHOT.providers) as Record<string, Record<string, Price>>
    const id = MODELS_DEV_PROVIDER[provider]!
    return Object.hasOwn(providers, id) ? { ...providers[id] } : {}
  }

  /** Refreshes the cache now and every `refreshMs` until `stop`, unless fetching is off. */
  start(): void {
    if (!this.fetching || this.#timer !== undefined || this.#abort.signal.aborted) return
    void this.refresh()
    this.#timer = setInterval(() => void this.refresh(), this.#refreshMs)
    this.#timer.unref()
  }

  /** Ends the refreshes, and the ask in flight. */
  stop(): void {
    clearInterval(this.#timer)
    this.#abort.abort()
  }

  /**
   * Asks models.dev for its prices, with the cache's ETag, and writes them to the cache file. Keeps the file as it is
   * when the ask fails, times out or isn't JSON, or its answer has no models or fewer than half the file's (the
   * snapshot's, with no file); a 304 only moves `fetched_at`. Never rejects; a refresh in flight is shared.
   */
  refresh(): Promise<void> {
    if (!this.fetching || this.#abort.signal.aborted) return Promise.resolve()
    this.#refreshing ??= this.#refresh()
      .catch((error: unknown) => this.#log(`couldn't refresh model prices: ${(error as Error)?.name ?? "error"}`))
      .finally(() => {
        this.#refreshing = undefined
      })
    return this.#refreshing
  }

  async #refresh(): Promise<void> {
    const old = this.#cache()
    const headers: Record<string, string> = old?.etag ? { "If-None-Match": old.etag } : {}
    const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(this.#timeoutMs)])
    let data: unknown
    let etag: string | null
    try {
      const response = await this.#fetch(MODELS_DEV_URL, { headers, signal })
      if (response.status === 304 && old) {
        this.#write(old, old.etag)
        return
      }
      if (!response.ok) {
        this.#log(`couldn't refresh model prices: models.dev answered ${response.status}`)
        return
      }
      etag = response.headers.get("etag")
      data = await response.json()
    } catch (error) {
      if (this.#abort.signal.aborted) return
      this.#log(`couldn't refresh model prices: ${(error as Error)?.name ?? "error"}`)
      return
    }
    const fresh = catalogFrom(data)
    const count = modelCount(fresh)
    const before = modelCount(old ?? SNAPSHOT)
    if (count === 0 || count < before / 2) {
      this.#log(`kept the model prices: models.dev listed ${count} priced models, against ${before}`)
      return
    }
    this.#write(fresh, etag)
  }

  #write(catalog: Catalog, etag: string | null): void {
    replaceFile(path.dirname(this.file), CATALOG_FILE, catalogText(catalog, { etag, fetched_at: this.#now() }))
  }

  /** The cache file's catalog; undefined when there is none or it can't be used, which is logged once. */
  #cache(): CacheFile | undefined {
    let bytes: Buffer | null
    try {
      bytes = readRegular(this.file, MAX_FILE_BYTES)
    } catch (error) {
      this.#note(`${this.file} can't be read (${(error as NodeJS.ErrnoException).code ?? "error"})`)
      return undefined
    }
    if (bytes === null) return undefined
    if (this.#read?.bytes.equals(bytes)) return this.#read.cache
    let cache: CacheFile
    try {
      cache = cacheSchema.parse(JSON.parse(bytes.toString("utf8")))
    } catch {
      this.#note(`${this.file} isn't a price catalog; using the prices the office shipped with`)
      return undefined
    }
    this.#read = { bytes, cache }
    this.#problem = null
    return cache
  }

  #note(problem: string): void {
    if (problem === this.#problem) return
    this.#problem = problem
    this.#log(problem)
  }
}
