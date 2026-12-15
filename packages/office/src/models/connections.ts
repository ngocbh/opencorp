/** This office's model connections: one Yian `ConnectionStore` at office/connections/auth.json, the office's own
 *  connection (`office`) among them, and their prices by connection id in office/connections/prices.json. */
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { AuthError, ConnectionStore, type Credentials, isStorageError, type SavedConnection } from "@ngocbh/yian/llm_clients"
import { type FileLock, FileLockError, isLocked, lockFile } from "@ngocbh/yian/platform"
import { type Connection, OFFICE } from "@opencorp/protocol"
import { z } from "zod"
import { connectionFields } from "../runtime/worker/job.ts"
import { errorKind } from "../runtime/worker/rpc.ts"
import { readRegular } from "../util/files.ts"
import { writePrivate } from "../util/private_files.ts"
import { PriceCatalog } from "./catalog.ts"
import { checkLlmConfig, type LlmConfig, type Method, type Price, priceSchema, Provider, ProviderError } from "./provider.ts"
import { readModelSettings, withoutSummary, withSummary } from "./summaries.ts"

/** Names no added connection may take: `default` and `login` are routes under /connections. */
export const RESERVED: ReadonlySet<string> = new Set([OFFICE, "default", "login"])

/** Valid names of added connections: lower-case letters, digits and inner `-`, at most 32 characters. */
export const NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/

/** The start of the name of a folder a login waits in while it is checked (`PendingLogin`). */
export const PENDING_PREFIX = ".pending-"

/** The lock a waiting login's process holds in its folder until it removes the folder: free, the login was left. */
export const PENDING_LOCK = "pending.lock"

/** How long, in ms, a sign-in's folder may be without its lock: `PendingLogin.create` makes the folder, then takes the
 *  lock, so the sweep (`Connections.sweepPending`) leaves a folder changed more recently. */
export const PENDING_GRACE_MS = 5000

/** What the office says of a login it can't hold in a store of its own to be checked (`SignInUnheld`). */
export const SIGN_IN_UNHELD = "the login can't be held in the connections folder to be checked; run `opencorp doctor`"

/** A login that can't be saved in a store of its own to be checked: the store in its folder can't be written, a
 *  Yian `StorageError`, whose text names the file. The office's problem, not the login's: its message is fixed. */
export class SignInUnheld extends ProviderError {
  override name = "SignInUnheld"

  constructor() {
    super(SIGN_IN_UNHELD)
  }
}

/** The store's file in office/connections. */
export const STORE_FILE = "auth.json"

/** The connections' own prices, by connection id, in office/connections. */
export const PRICES_FILE = "prices.json"

/** The record of what each model's provider said to a reasoning summary, in office/connections. */
export const SUMMARIES_FILE = "_summaries.json"

/** The most models the record keeps of each kind, the newest. */
const MAX_RECORDED = 1024

/** The largest prices file read, in bytes. */
const MAX_PRICES_BYTES = 4 * 1024 * 1024

/** The record's models, by `summaryId`, oldest first: those whose provider gives a reasoning summary, and those whose
 *  provider refused one. */
type SummaryRecord = { accepted: string[]; refused: string[] }

/** What a connection's model calls count at toward the cost cap, by model, and whether it is a subscription, which pays
 *  nothing for them (`Connections.capPrices`). */
export interface CapPrices {
  prices: Record<string, Price>
  subscription: boolean
}

/** The prices file: each connection's own prices, by model, under its id. */
const pricesSchema = z.record(z.string(), z.record(z.string(), priceSchema))

/** The office's store of connections: office/connections/auth.json in office folder `office`. */
export function storePath(office: string): string {
  return path.join(office, "connections", STORE_FILE)
}

/** A connection is no longer on this office. */
export class ConnectionGone extends ProviderError {
  override name = "ConnectionGone"
}

/** A name that can't name a connection: malformed or reserved. */
export class BadConnectionName extends RangeError {
  override name = "BadConnectionName"
}

/** A run's connection is gone, or no longer gives the endpoint, key or config the run had. */
export class RunMoved extends ProviderError {
  override name = "RunMoved"
}

/** A run's connection, `connection`, is there but can't be read or used now, which may pass. */
export class ConnectionUnusable extends RunMoved {
  override name = "ConnectionUnusable"
  readonly connection: string

  constructor(message: string, connection: string) {
    super(message)
    this.connection = connection
  }
}

/** A login to save as a connection, as Yian's `ConnectionStore.add` takes it. */
export interface Login {
  provider: string
  /** An API key with its headers, a subscription's tokens, or null for a server that takes none. */
  credentials: Credentials | null
  model: string
  /** Where calls go; null for the provider's own. */
  endpoint?: string | null
}

/** `error`, a Yian store's, as a `ProviderError`: its message may name the store's file, which the office logs, never
 *  shows a person. Any other error as it is. */
function storeError(error: unknown): unknown {
  return error instanceof AuthError ? new ProviderError(error.message) : error
}

/** `fn()`, with a Yian store's error as a `ProviderError` (`storeError`). */
function reading<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    throw storeError(error)
  }
}

/** The connections a run on `provider` may use (`allowConnections`): only its own, the one its `llm_config` names, in
 *  its store; none on no store (`connectionFields`). */
export function ownConnections(provider: Pick<Provider, "store" | "llm_config">): string[] {
  return connectionFields(provider.store, provider.llm_config).allow_connections
}

/** The options of Yian's `runFlow` and `advance` that give a run on `provider` its connections: the store, or `false`
 *  for none, and only its own connection (`ownConnections`). Never the user's own store. */
export function runConnections(provider: Pick<Provider, "store" | "llm_config">): {
  connections: string | false
  allowConnections: string[]
} {
  return { connections: provider.store ?? false, allowConnections: ownConnections(provider) }
}

/**
 * The folders of the logins left waiting in the connections folder `dir`: a crash or a kill ended the process that
 * held their lock (`PENDING_LOCK`), and each may hold a key or tokens. None when `dir` is missing. Throws as `fs` and
 * Yian's `isLocked` do.
 */
export function leftSignIns(dir: string): string[] {
  return pendingFolders(dir).filter((folder) => !isLocked(path.join(folder, PENDING_LOCK)))
}

/** The folders in `dir` a login waits in (`PENDING_PREFIX`), sorted; not a file or a link of that name. */
function pendingFolders(dir: string): string[] {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return []
    throw error
  }
  return names
    .filter((name) => name.startsWith(PENDING_PREFIX))
    .map((name) => path.join(dir, name))
    .filter((folder) => fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() === true)
    .sort()
}

/** Removes sign-in folder `folder` unless its process holds its lock, or it changed less than `PENDING_GRACE_MS` before
 *  `now`; whether it did. Throws as `fs` and Yian's `lockFile` do; a folder gone meanwhile is left. */
function sweptSignIn(folder: string, now: number): boolean {
  const changed = fs.lstatSync(folder, { throwIfNoEntry: false })?.mtimeMs
  if (changed === undefined || now - changed < PENDING_GRACE_MS) return false
  let lock: FileLock
  try {
    lock = lockFile(path.join(folder, PENDING_LOCK), { private: true })
  } catch (error) {
    // In progress, or gone since it was listed.
    if (error instanceof FileLockError && error.reason === "busy") return false
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return false
    throw error
  }
  try {
    fs.rmSync(folder, { recursive: true, force: true })
    return true
  } finally {
    lock.release()
  }
}

/**
 * A login saved alone in a store of its own, in a private folder of its own, so it can be checked before it is saved
 * to the office's store (`Connections.addFrom`). The folder is made inside the connections folder it is for, which
 * sandboxes and the command reader keep shells out of as they keep them from the store. Its process holds the
 * folder's lock (`PENDING_LOCK`) until `remove` deletes the folder, so a folder whose lock is free was left by a crash
 * (`Connections.sweepPending`). A subscription's copy shares its refresh token with the one saved from it, so it
 * isn't used after.
 */
export class PendingLogin {
  readonly store: ConnectionStore
  readonly name: string
  readonly #folder: string
  readonly #lock: FileLock

  private constructor(folder: string, name: string, lock: FileLock) {
    this.#folder = folder
    this.name = name
    this.#lock = lock
    this.store = new ConnectionStore(path.join(folder, STORE_FILE))
  }

  /** `login` saved as connection `name` in a fresh store in a new folder in `dir`, a private folder (a `Connections`'
   *  `dir`, made by `ensureDir`). Rejects with `SignInUnheld` when that store can't be written, and with
   *  `ProviderError` when Yian refuses the login, as for a key or endpoint it can't use; neither message names a
   *  value or a file. */
  static async create(login: Login, name: string, dir: string): Promise<PendingLogin> {
    const folder = fs.mkdtempSync(path.join(dir, PENDING_PREFIX))
    let lock: FileLock
    try {
      lock = lockFile(path.join(folder, PENDING_LOCK), { private: true })
    } catch (error) {
      fs.rmSync(folder, { recursive: true, force: true })
      throw error
    }
    const pending = new PendingLogin(folder, name, lock)
    try {
      await pending.store.add(name, {
        provider: login.provider,
        credentials: login.credentials,
        model: login.model,
        endpoint: login.endpoint ?? null,
      })
    } catch (error) {
      pending.remove()
      throw isStorageError(error) ? new SignInUnheld() : storeError(error)
    }
    return pending
  }

  /** The connection as saved. Throws `ConnectionGone` when it is no longer there. */
  get saved(): SavedConnection {
    const saved = reading(() => this.store.get(this.name))
    if (saved === null) throw new ConnectionGone(`the login being checked, '${this.name}', is gone`)
    return saved
  }

  /** What a run on it gets, on `model` (null: its own), as `Connections.resolve` gives a saved one but without a
   *  reasoning summary asked. */
  provider(model: string | null = null): Provider {
    const saved = this.saved
    return Provider.parse({
      llm_config: { connection: this.name, provider: saved.provider, model: model ?? saved.model },
      store: this.store.path,
      id: saved.id,
      method: saved.method,
    })
  }

  /** Deletes the store and its folder, then frees the folder's lock. */
  remove(): void {
    try {
      fs.rmSync(this.#folder, { recursive: true, force: true })
    } finally {
      this.#lock.release()
    }
  }
}

/** Throws `BadConnectionName` unless `name` may name an added connection. */
function checkName(name: string): void {
  if (typeof name !== "string" || !NAME.test(name)) {
    throw new BadConnectionName(`a connection name must match ${NAME.source}`)
  }
  if (RESERVED.has(name)) {
    throw new BadConnectionName(`'${name}' is reserved${name === OFFICE ? " for the office's own connection" : ""}`)
  }
}

/** The own field `key` of the JSON object in `bytes`; undefined if `bytes` isn't UTF-8 JSON of an object
 *  with that field. */
function jsonField(bytes: Buffer, key: string): unknown {
  let data: unknown
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes))
  } catch {
    return undefined
  }
  if (typeof data !== "object" || data === null || Array.isArray(data) || !Object.hasOwn(data, key)) return undefined
  return (data as Record<string, unknown>)[key]
}

export interface ConnectionsOptions {
  /** Where log lines go (default `console.error`). */
  log?: (line: string) => void
  /** models.dev's prices, under each connection's own (default: office/prices.json, else the shipped snapshot; never
   *  fetched). */
  catalog?: PriceCatalog
}

/**
 * Reads, writes and resolves the office's connections, which Yian's store keeps: the store's default is the one new
 * chats start on, and `office`, which `opencorp onboard` saves, can't be removed here.
 *
 * Adds through one `Connections` are serialised, so two adds never take the same free name.
 */
export class Connections {
  readonly office: string
  readonly dir: string
  readonly store: ConnectionStore
  readonly #log: (line: string) => void
  readonly #catalog: PriceCatalog
  #tail: Promise<unknown> = Promise.resolve()
  /** The problem with models.json last logged, so each is logged once. */
  #settingsProblem: string | null = null
  /** Whether the summary record couldn't be read when last read, so a garbled record is logged once. */
  #recordProblem = false
  /** Whether the prices file couldn't be read when last read, so it is logged once. */
  #pricesProblem = false

  constructor(office: string, options?: ConnectionsOptions) {
    this.office = office
    this.dir = path.join(office, "connections")
    this.store = new ConnectionStore(storePath(office))
    this.#log = options?.log ?? console.error
    this.#catalog = options?.catalog ?? new PriceCatalog(office, { log: this.#log, fetching: false })
  }

  /** The saved connections: `office` first, then the others, sorted. Rejects with `ProviderError` when the store
   *  can't be read. */
  async names(): Promise<string[]> {
    return this.#names()
  }

  #names(): string[] {
    const names = reading(() => this.store.list().map((saved) => saved.name))
    const others = names.filter((name) => name !== OFFICE).sort()
    return names.includes(OFFICE) ? [OFFICE, ...others] : others
  }

  /** Connection `name` as saved. Rejects with `BadConnectionName` when `name` isn't a connection name,
   *  `ConnectionGone` when there is no such connection, and `ProviderError` when the store can't be read. */
  async get(name: string): Promise<SavedConnection> {
    return this.#saved(name)
  }

  #saved(name: string): SavedConnection {
    if (name !== OFFICE) checkName(name)
    // Looked up first: the store's own error for a missing name names its file.
    const saved = reading(() => this.store.get(name))
    if (saved === null) throw new ConnectionGone(`there is no connection '${name}' on this office`)
    return saved
  }

  /** Connection `name` as clients see it. */
  async info(name: string): Promise<Connection> {
    return this.#info(this.#saved(name), await this.default())
  }

  /** Every connection as clients see it, and the default. */
  async infos(): Promise<[Connection[], string]> {
    const defaultName = await this.default()
    const saved = reading(() => this.store.list())
    const order = this.#names()
    const found = order.map((name) => this.#info(saved.find((each) => each.name === name)!, defaultName))
    return [found, defaultName]
  }

  /** The connection new chats start on: the store's default, else `office`. Rejects with `ProviderError` when the store
   *  can't be read. */
  async default(): Promise<string> {
    return reading(() => this.store.read().default) ?? OFFICE
  }

  /**
   * The prices connection `name`'s model calls are counted at, by model, and whether it is a subscription. A key's are
   * its own list over models.dev's prices for its provider, which the cost cap counts. A subscription pays nothing and
   * no cap counts it, but its chats show what the same tokens would cost on the API: its own list over the keys'
   * lists, `office` first, over models.dev's prices for openai. A model none lists is unpriced. Rejects as `get` does.
   */
  async capPrices(name: string): Promise<CapPrices> {
    return this.#capPrices(this.#saved(name), reading(() => this.store.list()))
  }

  /** What a model call on the connection whose id is `id` counts at, as `capPrices` says for its name; null when no
   *  connection has that id now: it was removed, or added again as another. Throws `ProviderError` when the store
   *  can't be read. */
  callPrices(id: string): CapPrices | null {
    const all = reading(() => this.store.list())
    const saved = all.find((each) => each.id === id)
    return saved === undefined ? null : this.#capPrices(saved, all)
  }

  /** models.dev's prices for `provider`'s models: what a call on a connection no longer here counts at, as a key's. */
  catalogPrices(provider: unknown): Record<string, Price> {
    return this.#catalog.prices(provider)
  }

  /** `saved`'s prices, `all` being every connection as one read of the store gave them: a second read could miss one
   *  removed in between. */
  #capPrices(saved: SavedConnection, all: readonly SavedConnection[]): CapPrices {
    const own = this.#prices()
    const catalog = this.#catalog.prices(saved.provider)
    if (saved.method !== "subscription") return { prices: { ...catalog, ...own[saved.id] }, subscription: false }
    const keys: Record<string, Price> = {}
    // `office` last, so its prices win, as `#names` orders them first.
    const others = all.filter((each) => each.name !== OFFICE).sort((a, b) => (a.name < b.name ? 1 : -1))
    for (const each of [...others, ...all.filter((one) => one.name === OFFICE)]) {
      if (each.name !== saved.name && each.method !== "subscription") Object.assign(keys, own[each.id])
    }
    return { prices: { ...catalog, ...keys, ...own[saved.id] }, subscription: true }
  }

  /** Saves `prices` as connection `id`'s own, in place of those it had; none removes them. Rejects as `writePrivate`
   *  does, and with `ProviderError` when office/connections isn't a private directory of this user. */
  setPrices(id: string, prices: Readonly<Record<string, Price>>): Promise<void> {
    return this.#queued(() => this.#setPrices(id, prices))
  }

  async #setPrices(id: string, prices: Readonly<Record<string, Price>> | null): Promise<void> {
    const all = this.#prices()
    if (prices === null || Object.keys(prices).length === 0) {
      if (!Object.hasOwn(all, id)) return
      delete all[id]
    } else {
      all[id] = { ...prices }
    }
    this.ensureDir()
    await writePrivate(path.join(this.dir, PRICES_FILE), JSON.stringify(all, null, 2) + "\n")
  }

  /** Each connection's own prices by id; none when the file is missing, or (logged once) can't be read. */
  #prices(): Record<string, Record<string, Price>> {
    const file = path.join(this.dir, PRICES_FILE)
    let bytes: Buffer | null = null
    try {
      bytes = readRegular(file, MAX_PRICES_BYTES)
    } catch {
      // Unreadable: as garbled, below.
    }
    if (bytes === null && !fs.existsSync(file)) return {}
    let parsed: z.output<typeof pricesSchema> | null = null
    try {
      if (bytes !== null) {
        const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes))
        const result = pricesSchema.safeParse(data)
        if (result.success) parsed = result.data
      }
    } catch {
      // Not JSON: as garbled.
    }
    if (parsed === null && !this.#pricesProblem) this.#log(`${file} can't be read; the connections have no own prices`)
    this.#pricesProblem = parsed === null
    return parsed ?? {}
  }

  /** The connection and model a chat on `connection` and `model` runs on, and whether it moved. A chat whose
   *  connection was removed moves to the default, on the default's own model. */
  async choice(connection: string | null, model: string | null): Promise<[string, string | null, boolean]> {
    const name = connection || OFFICE
    if (this.#names().includes(name)) return [name, model, false]
    return [await this.default(), null, true]
  }

  /** Makes `name` the default; rejects with `ConnectionGone` if there is no such connection, and `ProviderError` when
   *  the store can't be written. */
  async setDefault(name: string): Promise<void> {
    if (name !== OFFICE) checkName(name)
    return this.#queued(async () => {
      if (!this.#names().includes(name)) throw new ConnectionGone(`there is no connection '${name}' on this office`)
      try {
        await this.store.setDefault(name)
      } catch (error) {
        throw storeError(error)
      }
    })
  }

  /**
   * Removes the logins a crash or a kill left waiting in the connections folder (`leftSignIns`), each with a key or
   * tokens, as of `now`; one whose process still holds its lock is in progress and stays, as does one changed less
   * than `PENDING_GRACE_MS` before, which may not have taken its lock yet. One that can't be removed, as when its lock
   * isn't safe to take (a link, or readable by others), stays too, logged by its error's type to `log`, and the sweep
   * goes on. Returns how many it removed. Throws as `fs` does when the folder can't be listed; a missing one holds none.
   */
  sweepPending(log: (line: string) => void = () => {}, now: number = Date.now()): number {
    let removed = 0
    for (const folder of pendingFolders(this.dir)) {
      try {
        if (sweptSignIn(folder, now)) removed++
      } catch (error) {
        // By its type: a lock's error names its file.
        const reason = error instanceof FileLockError ? ` ${error.reason}` : ""
        log(`a sign-in left unfinished can't be removed (${errorKind(error)}${reason})`)
      }
    }
    return removed
  }

  /** office/connections, made 0700 (yian's store refuses a directory others can open). Throws `ProviderError` when it
   *  is a symlink, not a directory, another user's or unreadable, before any mode change. */
  ensureDir(): string {
    try {
      fs.mkdirSync(this.dir, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw error
    }
    const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants
    let fd: number
    try {
      // Through the fd: a chmod by path would follow a symlink planted there and change its target's mode.
      fd = fs.openSync(this.dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      // A symlink or a file gives ENOTDIR (O_DIRECTORY is checked first), else ELOOP; FreeBSD says EMLINK.
      if (code === "ENOTDIR" || code === "ELOOP" || code === "EMLINK") {
        throw new ProviderError(`${this.dir} must be a directory of its own, not a file or a symlink`)
      }
      // A folder this process can't read, its own or another user's: refused with a fix, not repaired through a path.
      if (code === "EACCES") throw new ProviderError(`can't open ${this.dir}; it must be this user's folder, mode 0700`)
      throw error
    }
    try {
      if (fs.fstatSync(fd).uid !== process.geteuid!()) throw new ProviderError(`${this.dir} belongs to another user`)
      fs.fchmodSync(fd, 0o700) // the umask may have narrowed it, or it was made by hand
    } finally {
      fs.closeSync(fd)
    }
    return this.dir
  }

  /**
   * Saves `pending`'s login to the office's store, with `prices` as its own (none by default), and returns its name.
   *
   * It is added under the first free name of `name`, `name-2`, …. With `replace`, it takes `name` itself, `office`
   * included, in place of the connection of that name: one of another provider is removed first, and stays the
   * default if it was. Yian's `addFrom` copies the login, waiting for a refresh of it in progress.
   *
   * Rejects with `RangeError` when `name` can't make a free connection name, `BadConnectionName` when `replace` names
   * none, `ProviderError` when the store can't be read or written, or refuses the login, and `signal`'s reason when it
   * aborted before the save began.
   */
  async addFrom(
    pending: PendingLogin,
    options: { name: string; replace?: boolean; prices?: Readonly<Record<string, Price>>; signal?: AbortSignal },
  ): Promise<string> {
    return this.#queued(async () => {
      // Checked here, after the saves queued before it: a cancel that came while it waited saves nothing.
      options.signal?.throwIfAborted()
      let name = options.name
      let makeDefault = false
      if (options.replace) {
        if (name !== OFFICE) checkName(name)
        const before = reading(() => this.store.get(name))
        if (before !== null && before.provider !== pending.saved.provider) {
          makeDefault = reading(() => this.store.read().default) === name
          await this.#remove(name)
        }
      } else {
        name = this.#freeName(name)
      }
      this.ensureDir()
      let added: SavedConnection
      try {
        added = (await this.store.addFrom(pending.store, pending.name, { as: name, makeDefault })).connection
      } catch (error) {
        throw storeError(error)
      }
      await this.#setPrices(added.id, options.prices ?? null)
      return name
    })
  }

  /**
   * Removes connection `name` and its login. Rejects with `RangeError` for `office`, `ConnectionGone` when there is
   * none, and `ProviderError` when the store can't be written.
   *
   * A running reply keeps the key it has, but one on a subscription may fail once it next reads or refreshes the
   * sign-in, which is gone.
   */
  async remove(name: string): Promise<void> {
    if (name === OFFICE) {
      throw new RangeError("office is the office's own connection; `opencorp onboard` changes it, and it can't be removed")
    }
    checkName(name)
    return this.#queued(() => this.#remove(name))
  }

  async #remove(name: string): Promise<void> {
    const saved = this.#saved(name)
    try {
      await this.store.remove(name)
    } catch (error) {
      throw storeError(error)
    }
    await this.#setPrices(saved.id, null)
  }

  /** What a run on connection `name` (null: `office`) and `model` (null: the connection's own) gets. Rejects
   *  with `BadConnectionName` when `name` isn't a connection name, `ConnectionGone` when there is no such
   *  connection, and `ProviderError` when the store can't be read or the `llm_config` isn't one yian takes
   *  (`checkLlmConfig`). */
  async resolve(name: string | null, model: string | null): Promise<Provider> {
    name = name ?? OFFICE
    const saved = this.#saved(name)
    // For Azure, the model is the deployment name.
    let llm: LlmConfig = { connection: name, provider: saved.provider, model: model || saved.model }
    // So the run log holds what the model was thinking: OpenAI shares it only as a summary, and only when asked.
    if (this.asksSummary(llm)) llm = withSummary(llm)
    try {
      // A run on a config yian won't take fails only once its worker starts it.
      checkLlmConfig(llm)
    } catch (error) {
      if (error instanceof ProviderError) throw new ProviderError(`connection '${name}': ${error.message}`)
      throw error
    }
    return Provider.parse({
      llm_config: llm,
      prices: this.#prices()[saved.id] ?? {},
      store: this.store.path,
      id: saved.id,
      method: saved.method,
    })
  }

  /** The provider to resume run `runId` on, which was started with `record`. Rejects with `RunMoved` when the
   *  run's connection is gone, can't be used (`ConnectionUnusable`), or no longer gives what the run had (another
   *  connection id: a login removed and added again); the message says why. */
  async forRun(record: RunRecord, runId: string): Promise<Provider> {
    const name = record.connection
    if (name !== OFFICE && (!NAME.test(name) || RESERVED.has(name))) {
      throw new RunMoved(`run ${runId}'s record names no connection`)
    }
    const provider = await this.#forRun(name, record.model)
    if (configHash(provider) !== record.configSha256) {
      throw new RunMoved(`connection '${name}' changed since run ${runId}`)
    }
    return provider
  }

  /**
   * Whether a run on `llm` asks its model for a reasoning summary: `llm` names provider openai (its key, a ChatGPT
   * subscription, Azure or another endpoint), models.json leaves reasoning summaries on, and the provider didn't
   * refuse one for this model on this login (`refuseSummaries`). Whatever summary `llm` itself carries. `llm` names
   * its connection in the store at `store` (the office's by default). Reads models.json and the record now; a problem
   * with either is logged once.
   */
  asksSummary(llm: LlmConfig | null, store: string = this.store.path): boolean {
    if (llm?.provider !== "openai") return false
    const { reasoningSummaries, problem } = readModelSettings(this.office)
    if (problem !== this.#settingsProblem) {
      this.#settingsProblem = problem
      if (problem !== null) this.#log(`reasoning summaries are off until it's fixed: ${problem}`)
    }
    return reasoningSummaries && !this.#summaries().refused.includes(this.summaryId(llm, store))
  }

  /** Whether the record says what the provider of `llm` (its login and model) does with a reasoning summary, or no run
   *  on `llm` would ask for one (not provider openai). Reads the record now. */
  knowsSummary(llm: LlmConfig | null, store: string = this.store.path): boolean {
    if (llm?.provider !== "openai") return true
    const id = this.summaryId(llm, store)
    const { accepted, refused } = this.#summaries()
    return accepted.includes(id) || refused.includes(id)
  }

  /** Records that the provider of `llm` (its login and model) gives a reasoning summary. Rejects as `refuseSummaries`
   *  does. */
  acceptSummaries(llm: LlmConfig, store: string = this.store.path): Promise<void> {
    return this.#recordSummaries(this.summaryId(llm, store), true)
  }

  /** Records that the provider of `llm` (its login and model) refused a reasoning summary, so runs on it ask for none
   *  (`asksSummary`). Rejects as `writePrivate` does, and with `ProviderError` when office/connections isn't a private
   *  directory of this user. */
  refuseSummaries(llm: LlmConfig, store: string = this.store.path): Promise<void> {
    return this.#recordSummaries(this.summaryId(llm, store), false)
  }

  /**
   * What the summary record knows a model by: a hash of `llm` without its connection's name or summary, and of how the
   * connection it names in the store at `store` sends (its provider, method, endpoint, OpenAI ids and header names),
   * with a hash of its key: the same login saved again in another store, as a checked one is, is known by the same id.
   * A connection that can't be read counts as none.
   */
  summaryId(llm: LlmConfig, store: string = this.store.path): string {
    const { connection: name, ...rest } = withoutSummary(llm)
    let login: Record<string, unknown> | null = null
    if (typeof name === "string") {
      try {
        const opened = store === this.store.path ? this.store : new ConnectionStore(store)
        const saved = opened.get(name)
        if (saved !== null) {
          const { provider, method, endpoint, organization, project, headerNames } = saved
          const key = method === "api_key" ? sha256(opened.secrets(saved.id).join("\0")) : null
          login = { provider, method, endpoint, organization, project, header_names: headerNames, key }
        }
      } catch (error) {
        if (!(error instanceof AuthError)) throw error
      }
    }
    return sha256(sortedJson({ llm_config: rest, login }))
  }

  /** Records `id`'s model as one whose provider gives a reasoning summary, or refused one, in place of what the record
   *  said of it. */
  #recordSummaries(id: string, gives: boolean): Promise<void> {
    return this.#queued(async () => {
      const { accepted, refused } = this.#summaries()
      const other = (ids: string[]) => ids.filter((each) => each !== id)
      const record: SummaryRecord = gives
        ? { accepted: [...other(accepted), id].slice(-MAX_RECORDED), refused: other(refused) }
        : { accepted: other(accepted), refused: [...other(refused), id].slice(-MAX_RECORDED) }
      this.ensureDir()
      await writePrivate(path.join(this.dir, SUMMARIES_FILE), JSON.stringify(record))
    })
  }

  /** The summary record; empty when it is missing, or (logged once) can't be read. Read without the folder's lock:
   *  `writePrivate` replaces it whole. */
  #summaries(): SummaryRecord {
    const file = path.join(this.dir, SUMMARIES_FILE)
    let bytes: Buffer | null = null
    try {
      // Null for a link, a FIFO or a file too large, as for a missing one.
      bytes = readRegular(file, 2 * MAX_RECORDED * 100)
    } catch {
      // Unreadable: as garbled, below.
    }
    if (bytes === null && !fs.existsSync(file)) return { accepted: [], refused: [] }
    const ids = (key: string) => {
      const value = bytes === null ? undefined : jsonField(bytes, key)
      return Array.isArray(value) && value.every((id) => typeof id === "string") ? (value as string[]) : null
    }
    const accepted = ids("accepted")
    const refused = ids("refused")
    const good = accepted !== null && refused !== null
    // Asking again costs at most a refusal, which records it anew.
    if (!good && !this.#recordProblem) this.#log(`${file} can't be read; asking every model for reasoning summaries`)
    this.#recordProblem = !good
    return good ? { accepted, refused } : { accepted: [], refused: [] }
  }

  /** Runs `body` after every queued body before it, failed or not. */
  #queued<T>(body: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(() => body())
    this.#tail = run.catch(() => undefined)
    return run
  }

  /** `resolve(name, model)`, with each reason it can't be used as a `RunMoved`, without a cause. */
  async #forRun(name: string, model: string | null): Promise<Provider> {
    try {
      return await this.resolve(name, model)
    } catch (error) {
      if (error instanceof ConnectionGone) throw new RunMoved(`connection '${name}' was removed`)
      // A ProviderError's message is value-free, so it is the only part of the error carried over.
      if (error instanceof ProviderError) throw new ConnectionUnusable(error.message, name)
      throw error
    }
  }

  /** `base`, or `base-2`, `base-3`, …: the first no saved connection has and that isn't reserved. */
  #freeName(base: string): string {
    const taken = new Set(this.#names())
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base}-${n}`
      // also ends the loop once the suffix makes the name too long
      if (!NAME.test(name)) throw new RangeError(`a connection name must match ${NAME.source}`)
      if (!RESERVED.has(name) && !taken.has(name)) return name
    }
  }

  #info(saved: SavedConnection, defaultName: string): Connection {
    const { name, method, model } = saved
    return { name, provider: connectionLabel(saved), method, model, default: name === defaultName }
  }
}

/** Whether `provider` signs in to a ChatGPT subscription. */
export function runsOnSubscription(provider: Pick<Provider, "method">): boolean {
  return provider.method === "subscription"
}

/** What a run on `provider` sends that text must never show: its connection's key and header values, or its
 *  subscription's tokens, read now from its store, since yian refreshes them during runs; none when it can't be read. */
export function runSecrets(provider: Pick<Provider, "store" | "id">): string[] {
  const { store, id } = provider
  if (store === null || id === null) return []
  const where = `${store}\0${id}`
  let seen = SEEN.get(where)
  if (seen === undefined) SEEN.set(where, (seen = new Set()))
  try {
    for (const secret of new ConnectionStore(store).secrets(id)) {
      // Moved to the end, so the oldest go first.
      seen.delete(secret)
      seen.add(secret)
    }
  } catch (error) {
    if (!(error instanceof AuthError)) throw error
  }
  while (seen.size > MAX_SEEN) seen.delete(seen.values().next().value!)
  return [...seen]
}

/** Every secret `runSecrets` read of each connection in this process: an old access token stays valid, and may be
 *  quoted, after a refresh replaced it. */
const SEEN = new Map<string, Set<string>>()

/** The most secrets kept per connection: about ten refreshes' worth, each older one long expired. */
const MAX_SEEN = 32

/** `value` as compact JSON with every object's keys sorted, so equal values always give the same text. */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`
  if (typeof value === "object" && value !== null) {
    const fields = value as Record<string, unknown>
    return `{${Object.keys(fields)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${sortedJson(fields[k])}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

/** `llm` without the name of the connection it names: a run is pinned to the connection's id. */
function withoutName(llm: LlmConfig | null): LlmConfig | null {
  if (llm === null) return null
  const { connection: _, ...rest } = llm
  return rest
}

/** A hash of everything a run gets from `provider`: its config but the connection's name, its env, and the
 *  connection's id, which a login saved again under the same name doesn't keep. */
export function configHash(provider: Provider): string {
  return sha256(sortedJson({ llm_config: withoutName(provider.llm_config), env: provider.env, id: provider.id }))
}

/**
 * The pin of what a run gets from `provider` that yian replays on each advance: its config but the connection's name
 * and the reasoning summary, its env, and the connection's id. A key rotated, or a summary setting changed, keeps the
 * pin: yian takes the connection's key again, and the summary request it recorded is replayed.
 */
export function pinHash(provider: Provider): string {
  const llm = provider.llm_config === null ? null : withoutName(withoutEmptyOpenai(withoutSummary(provider.llm_config)))
  return sha256(sortedJson({ llm_config: llm, env: provider.env, id: provider.id }))
}

/** `llm` without an empty `openai.reasoning` block, and without an `openai` block left empty: the summary comes and
 *  goes inside them (`withSummary`, `withoutSummary`), so an empty one says nothing a run replays. */
function withoutEmptyOpenai(llm: LlmConfig): LlmConfig {
  const block = llm.openai
  if (typeof block !== "object" || block === null || Array.isArray(block)) return llm
  const { reasoning, ...rest } = block as Record<string, unknown>
  const empty = (value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0
  const openai = reasoning === undefined || empty(reasoning) ? rest : { ...rest, reasoning }
  const { openai: _, ...others } = llm
  return Object.keys(openai).length > 0 ? { ...others, openai } : others
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")

/** What a run was started on: its connection and model, and a hash of what they gave it; the values
 *  `Store.setRunConfig` keeps in the run's row. */
export type RunRecord = {
  connection: string
  model: string | null
  /** For resume: the `configHash` of the provider the run was started with. */
  configSha256: string
}

/** The values a run started on `connection` and `model`, which give it `provider`, keeps. */
export function runRecord(connection: string, model: string | null, provider: Provider): RunRecord {
  return { connection, model, configSha256: configHash(provider) }
}

/** The host name of `endpoint`, or "" when it isn't a URL. */
function endpointHost(endpoint: string | null | undefined): string {
  return URL.parse(String(endpoint ?? ""))?.hostname ?? ""
}

/** The host of OpenAI's own API. */
const OPENAI_HOST = "api.openai.com"

/** The host name ending of Azure OpenAI resources in the commercial cloud. */
const COMMERCIAL_AZURE = ".azure.com"

/** The host name endings of Azure OpenAI resources: the commercial, Government and China clouds. */
const AZURE_HOSTS = [COMMERCIAL_AZURE, ".azure.us", ".azure.cn"]

/** Whether `endpoint` is an Azure OpenAI resource in the commercial cloud. */
export function commercialAzure(endpoint: string | null | undefined): boolean {
  return endpointHost(endpoint).endsWith(COMMERCIAL_AZURE)
}

/** Whether `endpoint` is an Azure OpenAI resource, in the commercial, Government or China cloud. */
export function azureEndpoint(endpoint: string | null | undefined): boolean {
  const host = endpointHost(endpoint)
  return AZURE_HOSTS.some((ending) => host.endsWith(ending))
}

/** A short name for the provider of a connection: `chatgpt` (a subscription), `azure` (openai at an Azure OpenAI
 *  resource), `custom` (openai at another endpoint), or the provider's own name. */
export function connectionLabel(saved: { provider: string; endpoint?: string | null; method?: Method | null }): string {
  if (saved.method === "subscription") return "chatgpt"
  if (saved.provider === "openai" && saved.endpoint && endpointHost(saved.endpoint) !== OPENAI_HOST) {
    return azureEndpoint(saved.endpoint) ? "azure" : "custom"
  }
  return saved.provider
}

/** The v1 endpoint of an Azure OpenAI resource given by its name or its endpoint URL. */
export function azureBaseUrl(answer: string): string {
  let url = answer.trim().replace(/\/+$/, "")
  if (url.endsWith("/openai/v1")) url = url.slice(0, -"/openai/v1".length)
  if (!url.includes("://")) url = url.includes(".") ? `https://${url}` : `https://${url}.openai.azure.com`
  return `${url}/openai/v1/`
}

/** Whether `file` is a regular file, following symlinks. */
export function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}
