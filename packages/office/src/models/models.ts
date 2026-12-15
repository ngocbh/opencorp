/** The models each connection offers, listed from its provider. */
import {
  ApiKeyCredentials,
  type AuthRequest,
  AuthError,
  type ConnectionStore,
  ModelListError as HostListError,
  HttpResponse,
  listConnectionModels,
  listModels as hostModels,
  OpenAIAuth,
  type SavedConnection,
} from "@ngocbh/yian/llm_clients"
import type { ModelList } from "@opencorp/protocol"
import type { z } from "zod"
import { plainAuthError } from "../runtime/worker/rpc.ts"
import { BadConnectionName, type Connections, connectionLabel } from "./connections.ts"
import { ProviderError } from "./provider.ts"

/** How long one listing may take, in ms: under the TUI's 15 s read timeout. */
export const DEADLINE_MS = 8_000

/** How long a listing is used before the connection is listed again, in ms. */
export const FRESH_MS = 300_000

/** The fixed reason a listing that ran out of time gives; yian uses the same words. */
export const TIMED_OUT = "timed out"

/** The last Azure OpenAI API version whose data plane lists a resource's deployments with only its key. */
export const AZURE_DEPLOYMENTS_API = "2022-12-01"

/** The model a connection to these providers is saved with when the owner names none; yian has no default model. */
export const DEFAULT_MODELS: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null), { openai: "gpt-5.5", anthropic: "claude-sonnet-4-5" }),
)

/** Providers whose servers may take no key. */
export const KEYLESS: readonly string[] = Object.freeze(["ollama", "vllm"])

/** Models couldn't be listed; the message says why and never holds the key. `status` is the HTTP status of a reply
 *  that refused the listing. */
export class ModelListError extends Error {
  override name = "ModelListError"
  readonly status: number | null

  constructor(message: string, status: number | null = null) {
    super(message)
    this.status = status
  }
}

/** A connection's `ModelList`, as the protocol gives it. */
export type ModelListing = z.output<typeof ModelList>

/** A connection's `ModelList`, and whether its provider refused the key: `refused` is non-enumerable, so it never
 *  reaches JSON or a client. */
export type Listing = ModelListing & { readonly refused: boolean }

/** `fields` with `refused` as a non-enumerable property. */
function listing(fields: ModelListing, refused: boolean): Listing {
  return Object.defineProperty(fields, "refused", { value: refused, enumerable: false }) as Listing
}

/** The office's sender for Azure: one exchange, body included, within `timeoutMs`, never following a redirect (the
 *  `api-key` header would go with it); a body that isn't JSON gives `null` data. */
const fetchJson: AuthRequest = async (method, url, { headers, timeoutMs }) => {
  const timeout = AbortSignal.timeout(timeoutMs)
  try {
    const reply = await fetch(url, { method, headers, redirect: "manual", signal: timeout })
    const text = await reply.text()
    let data: unknown = null
    try {
      data = JSON.parse(text)
    } catch {
      // not JSON: no data
    }
    return new HttpResponse(reply.status, data)
  } catch (error) {
    // The same error however far the exchange got.
    if (timeout.aborted) throw timeout.reason
    throw error
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * The deployments at the Azure OpenAI resource whose v1 endpoint is `baseUrl` that are ready and not embedding
 * models, in Azure's order. `request` stands in for the office's sender.
 *
 * Throws `ModelListError`: they couldn't be listed.
 */
export async function azureDeployments(
  baseUrl: string,
  key: string,
  options: { timeoutMs: number; request?: AuthRequest },
): Promise<string[]> {
  const { timeoutMs, request = fetchJson } = options
  let root = baseUrl.replace(/\/+$/, "")
  if (root.endsWith("/openai/v1")) root = root.slice(0, -"/openai/v1".length)
  let reply: HttpResponse
  try {
    reply = await request("GET", `${root}/openai/deployments?api-version=${AZURE_DEPLOYMENTS_API}`, {
      headers: { "api-key": key },
      timeoutMs,
    })
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "TimeoutError") {
      throw new ModelListError(TIMED_OUT)
    }
    // Yian's lister's wording: the host is the endpoint the owner typed, which a reply never quotes.
    throw new ModelListError("can't reach host")
  }
  if (reply.status !== 200) throw new ModelListError(`HTTP ${reply.status}`, reply.status)
  const data = isObject(reply.data) ? reply.data["data"] : undefined
  if (!Array.isArray(data)) throw new ModelListError("the reply isn't a deployment list")
  const ids: string[] = []
  // Entries say no more about what a model can do than its name.
  for (const entry of data) {
    if (!isObject(entry)) throw new ModelListError("the reply isn't a deployment list")
    if (entry["status"] !== "succeeded") continue
    const model = Object.hasOwn(entry, "model") ? entry["model"] : ""
    if (typeof model !== "string") throw new ModelListError("the reply isn't a deployment list")
    if (model.includes("embedding")) continue
    const id = entry["id"]
    if (typeof id !== "string") throw new ModelListError("the reply isn't a deployment list")
    ids.push(id)
  }
  return ids
}

const TEXT_PREFIXES = ["gpt-", "chatgpt-", "o1", "o3", "o4"]
const NOT_TEXT = ["realtime", "audio", "image", "transcribe", "tts"]

/** The general text models among `models`, as `yian auth` offers them. */
function textModels(models: readonly string[]): string[] {
  return models.filter(
    (name) => TEXT_PREFIXES.some((prefix) => name.startsWith(prefix)) && !NOT_TEXT.some((part) => name.includes(part)),
  )
}

/**
 * The models the host of `provider` at `baseUrl` (null: the provider's own) lists for `key`, sorted, or null when
 * the provider has no listing; at OpenAI's own host, only its text models. `request` stands in for yian's sender.
 *
 * Throws `ModelListError`: they couldn't be listed.
 */
export async function providerModels(
  provider: string,
  key: string | null,
  baseUrl: string | null,
  options: { timeoutMs: number; request?: AuthRequest },
): Promise<string[] | null> {
  let ids: readonly string[] | null
  try {
    ids = await hostModels(provider, {
      apiKey: key,
      baseUrl,
      timeout: options.timeoutMs / 1000,
      request: options.request,
    })
  } catch (error) {
    // Yian's messages are fixed and safe to show; the status says whether the key was refused.
    if (error instanceof HostListError) throw new ModelListError(error.message, error.status)
    throw error
  }
  if (ids === null) return null
  return provider === "openai" && baseUrl === null ? textModels(ids) : [...ids]
}

/** Connection `name` unlisted: it offers only `model`, its configured one (null: none), and `error` says why when it
 *  couldn't be listed; `refused` says whether its provider refused the key. */
export function ownModels(
  model: string | null,
  name: string,
  error: string | null = null,
  options: { refused?: boolean } = {},
): Listing {
  const models = model ? [{ id: model, name: null }] : []
  return listing({ connection: name, models, listed: false, error }, options.refused ?? false)
}

/** The type of `error`, the only thing logged about an unexpected one: its message could quote a request. */
export const typeName = (error: unknown): string => (error instanceof Error ? error.constructor.name : typeof error)

/** The ids `store`'s connection `saved` is offered, in its provider's order or sorted, or null when it has no listing;
 *  at OpenAI's own host, only its text models. Azure is listed by its deployments, with the key read from `store`. */
async function connectionModels(
  store: ConnectionStore,
  saved: SavedConnection,
  timeoutMs: number,
  request: AuthRequest | undefined,
): Promise<string[] | null> {
  const label = connectionLabel(saved)
  // The office's Azure connections are provider openai at a resource's v1 endpoint, which lists no models.
  if (saved.provider === "openai" && label === "azure") {
    const { credentials } = await store.credentials(saved.id, { name: saved.name })
    if (!(credentials instanceof ApiKeyCredentials)) return null
    return azureDeployments(saved.endpoint, credentials.apiKey, { timeoutMs, request })
  }
  const ids = await listConnectionModels(store, saved.name, {
    timeout: timeoutMs / 1000,
    ...(request === undefined
      ? {}
      : {
          listModels: (provider, options) => hostModels(provider, { ...options, request }),
          openAIAuth: (options) => new OpenAIAuth({ ...options, request }),
        }),
  })
  if (ids === null) return null
  return saved.provider === "openai" && label === "openai" ? textModels(ids) : [...ids]
}

/** Lists connection `name` of `store` within `timeoutMs` per request, `model` first; never rejects. */
async function listed(
  store: ConnectionStore,
  name: string,
  model: string | null,
  timeoutMs: number,
  request: AuthRequest | undefined,
  log: (line: string) => void,
): Promise<Listing> {
  let ids: string[]
  try {
    const saved = store.get(name)
    if (saved === null) return ownModels(model, name, "the connection is gone")
    const found = await connectionModels(store, saved, timeoutMs, request)
    if (found === null) return ownModels(model, name)
    ids = found
  } catch (error) {
    if (error instanceof HostListError) {
      const message = error.timedOut ? TIMED_OUT : error.message
      return ownModels(model, name, message, { refused: error.status === 401 || error.status === 403 })
    }
    if (error instanceof ModelListError) {
      return ownModels(model, name, error.message, { refused: error.status === 401 || error.status === 403 })
    }
    // A plain AuthError says only what failed and its status, as a subscription's refusal does; the store's own
    // errors, which may name its file, are its subclasses, logged by type below.
    if (plainAuthError(error)) {
      const refused = error.status === 401 || error.status === 403
      return ownModels(model, name, error.message, { refused })
    }
    log(`listing the models of connection ${name} failed (${typeName(error)})`)
    return ownModels(model, name, "the listing failed")
  }
  // The configured model answered when the connection was added, though a host may list only dated ids for an
  // alias, and textModels may drop it.
  if (model && !ids.includes(model)) ids = [model, ...ids]
  return listing({ connection: name, models: ids.map((id) => ({ id, name: null })), listed: true, error: null }, false)
}

/** Options for `listModels`. */
export interface ListOptions {
  /** How long the listing may take, in ms; `DEADLINE_MS` by default. */
  deadlineMs?: number
  /** Stands in for the HTTP senders (yian's, and the office's for Azure). */
  request?: AuthRequest
  /** The model offered first, as the connection's own; its saved model by default, none for null. */
  model?: string | null
  /** Where a failure's line goes; `console.error` by default. */
  log?: (line: string) => void
}

/**
 * The models connection `name` of `store` offers, within `deadlineMs`.
 *
 * Listed through Yian's `listConnectionModels`, with the connection's own key, sign-in and endpoint; Azure by its
 * deployments. A listed connection offers its own model first if its host doesn't list it. A connection whose provider
 * has no listing offers only its own model; so does a listing that fails, with `error` giving the HTTP status or
 * another reason, never the key.
 */
export async function listModels(store: ConnectionStore, name: string, options: ListOptions = {}): Promise<Listing> {
  const { deadlineMs = DEADLINE_MS, request, log = console.error } = options
  let model: string | null
  try {
    model = options.model === undefined ? (store.get(name)?.model ?? null) : options.model
  } catch (error) {
    if (!(error instanceof AuthError)) throw error
    log(`the store of connection ${name} can't be read (${typeName(error)})`)
    return ownModels(null, name, "the connection can't be read")
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  // A listing past the deadline is left to finish, not aborted: stopping a subscription mid-refresh could drop a
  // token OpenAI has already rotated.
  const late = new Promise<Listing>((resolve) => {
    timer = setTimeout(() => resolve(ownModels(model, name, TIMED_OUT)), deadlineMs)
  })
  try {
    return await Promise.race([listed(store, name, model, deadlineMs, request, log), late])
  } finally {
    clearTimeout(timer)
  }
}

/** Listing a connection's models ran out of time. */
export class ListTimeout extends Error {
  override name = "ListTimeout"
}

/** Lists connection `name` of `store` within `deadlineMs`, as `listModels` does; `model` is offered first as its
 *  own (its saved one by default, none for null). */
export type Lister = (
  store: ConnectionStore,
  name: string,
  options: { deadlineMs: number; model?: string | null },
) => Promise<ModelListing>

/** Options for `ModelCache`. */
export interface ModelCacheOptions {
  /** Lists a connection; `listModels` by default. */
  lister?: Lister
  /** Dates the entries, in ms; `performance.now` by default. */
  clock?: () => number
  /** Where log lines go; `console.error` by default. */
  log?: (line: string) => void
}

type Entry = { at: number; hash: string; listing: ModelListing }

/** What a listing of `saved` depends on: its id, which a login saved again doesn't keep, and its model. */
const listingHash = (saved: SavedConnection): string => `${saved.id}\0${saved.model}`

/** Whether `promise` settles, either way, within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, ms))
  })
  const settled = promise.then(
    () => true,
    () => true,
  )
  try {
    return await Promise.race([settled, late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Each connection's listing, kept `FRESH_MS`, and made by one caller at a time per connection.
 *
 * A connection being listed has its flight, so a slow connection never holds up another, and a caller that finds a
 * listing under way waits for it rather than listing again. `clock` dates the entries.
 */
export class ModelCache {
  readonly connections: Connections
  /** Lists a connection, saved or not: the cache's listings, and a connection being added. */
  readonly lister: Lister
  readonly #clock: () => number
  readonly #log: (line: string) => void
  readonly #entries = new Map<string, Entry>()
  readonly #flights = new Map<string, Promise<ModelListing>>()

  constructor(connections: Connections, options: ModelCacheOptions = {}) {
    this.connections = connections
    this.#log = options.log ?? console.error
    const log = this.#log
    this.lister = options.lister ?? ((store, name, { deadlineMs, model }) => listModels(store, name, { deadlineMs, model, log }))
    this.#clock = options.clock ?? (() => performance.now())
  }

  /**
   * The models connection `name` offers, listed again if `refresh`, if older than `FRESH_MS`, or if the last
   * listing failed; by `deadlineMs` (`DEADLINE_MS` by default).
   *
   * Rejects with `BadConnectionName` when `name` isn't a connection name, `ConnectionGone` when there is no such
   * connection, and `ProviderError` when the store can't be read.
   */
  async get(name: string, options: { refresh?: boolean; deadlineMs?: number } = {}): Promise<ModelListing> {
    const end = performance.now() + (options.deadlineMs ?? DEADLINE_MS)
    const conn = await this.connections.get(name)
    const entry = this.#entries.get(name)
    if (
      !options.refresh &&
      entry !== undefined &&
      entry.hash === listingHash(conn) &&
      entry.listing.error === null &&
      this.#clock() - entry.at < FRESH_MS
    ) {
      return entry.listing
    }
    return this.#list(name, conn, entry, end)
  }

  /**
   * Those of `names` that offer `model`, using any listing kept, however old, and listing the rest and those whose
   * last listing failed.
   *
   * Rejects with `ListTimeout` when `deadlineMs` passes before every connection was listed, and as `get` does.
   */
  async offers(names: Iterable<string>, model: string, options: { deadlineMs: number }): Promise<string[]> {
    const end = performance.now() + options.deadlineMs
    const found: string[] = []
    for (const name of names) {
      const conn = await this.connections.get(name)
      const entry = this.#entries.get(name)
      let got: ModelListing
      // A listing that failed says nothing about the models, so it doesn't count as an answer.
      if (
        entry !== undefined &&
        entry.hash === listingHash(conn) &&
        (entry.listing.listed || entry.listing.error === null)
      ) {
        got = entry.listing
      } else {
        got = await this.#list(name, conn, entry, end)
        // Yian says "timed out" in the same fixed words, so a host that times out counts as a timeout too.
        if (got.error === TIMED_OUT) throw new ListTimeout(`listing the models of connection '${name}' took too long`)
      }
      if (got.models.some((m) => m.id === model)) found.push(name)
    }
    return found
  }

  /** Forgets the listing of connection `name`, or of every connection. */
  invalidate(name?: string): void {
    if (name === undefined) this.#entries.clear()
    else this.#entries.delete(name)
  }

  /** Lists every connection not listed in the last `FRESH_MS`; settles once each is listed, and never rejects. */
  async warm(): Promise<void> {
    let names: string[]
    try {
      names = await this.connections.names()
    } catch (error) {
      if (error instanceof ProviderError) {
        this.#log("the office's connections can't be read; no models are listed ahead of time")
      } else {
        this.#log(`listing the office's connections failed (${typeName(error)})`)
      }
      return
    }
    await Promise.all(
      names.map(async (name) => {
        try {
          await this.get(name)
        } catch (error) {
          if (error instanceof ProviderError || error instanceof BadConnectionName) {
            this.#log(`connection ${name} can't be read; its models aren't listed ahead of time`)
          } else {
            this.#log(`listing the models of connection ${name} failed (${typeName(error)})`)
          }
        }
      }),
    )
  }

  /** Lists connection `name`, unless another caller lists it while this one waits; `seen` is the entry this caller
   *  found, and `end` the `performance.now()` it must be done by. */
  async #list(name: string, conn: SavedConnection, seen: Entry | undefined, end: number): Promise<ModelListing> {
    for (let running = this.#flights.get(name); running !== undefined; running = this.#flights.get(name)) {
      if (!(await settlesWithin(running, end - performance.now()))) return ownModels(conn.model, name, TIMED_OUT)
      const entry = this.#entries.get(name)
      // listed while this caller waited
      if (entry !== undefined && entry !== seen && entry.hash === listingHash(conn)) return entry.listing
    }
    const remaining = end - performance.now()
    if (remaining <= 0) return ownModels(conn.model, name, TIMED_OUT)
    const flight: Promise<ModelListing> = this.lister(this.connections.store, name, { deadlineMs: remaining })
      .then((listing) => {
        this.#entries.set(name, { at: this.#clock(), hash: listingHash(conn), listing })
        return listing
      })
      .finally(() => {
        if (this.#flights.get(name) === flight) this.#flights.delete(name)
      })
    this.#flights.set(name, flight)
    return flight
  }
}
