/** A memory the office keeps, served to the worker over its channel: yian's FileMemory contract, each call a
 *  request. A run reads it, and changes it only when the job marks it writable, through the office. */
import {
  type Applied,
  type Author,
  type ChangeEntry,
  ChangeIdReusedError,
  type Erased,
  FileMemory,
  MemoryBase,
  MemoryBusyError,
  type MemoryContract,
  type MemoryInfo,
  MemoryMissingError,
  type MemorySession,
  type Recall,
} from "@ngocbh/yian"
import type { JsonObject } from "@ngocbh/yian/run"
import { ReportedToolError } from "@ngocbh/yian/tools"
import { ChannelClosed, type Frame } from "./channel.ts"
import { RemoteError, type RequestType, type Rpc } from "./rpc.ts"

/** Why a run can't change, undo, erase, list the history of or reset an office memory: the office keeps it. */
export const READ_ONLY = "the office keeps this memory; a run only reads it"

/**
 * The office memory `name` of the worker's job, with FileMemory's contract: `open`, and a session's `snapshot`, read
 * tool `call` and `close`, are each one `memory_<op>` request. A change or an undo is a `memory_apply` or `memory_undo`
 * request when the job marks the memory `writable`, which the office takes only for a memory it bound writable, as its
 * own author and under its own change id prefix; otherwise it is refused with `READ_ONLY`, which the model reads. An
 * erase, the history and `reset` throw `READ_ONLY`. A refusal sends nothing.
 *
 * An error reply is thrown as yian's memory contract has it: `busy` and `missing` as yian's `MemoryBusyError` and
 * `MemoryMissingError`, and `change_id_reused` as its `ChangeIdReusedError` naming the run's own change id; `refused`,
 * a refusal the model reads, as a `ReportedToolError`, permanent when the reply says so; and any other reply or a
 * closed channel as a Node system error (code `EIO`, syscall `read`). An aborted signal rejects with its reason.
 */
export class RemoteMemory extends MemoryBase {
  static override readonly contract: MemoryContract = FileMemory.contract
  /** Whether the job marks the memory writable, so a change or an undo goes to the office. */
  readonly writable: boolean

  constructor(
    readonly rpc: Rpc,
    readonly name: string,
    { writable = false }: { writable?: boolean } = {},
  ) {
    super()
    this.writable = writable
  }

  override async open(o: {
    create: boolean
    itemType: JsonObject | null
    signal: AbortSignal
  }): Promise<MemorySession> {
    const fields = { memory: this.name, create: o.create, item_type: o.itemType }
    const reply = await request(this.rpc, "memory_open", fields, { signal: o.signal })
    // The office end is trusted office code: its reply fields are what its session gave.
    const id = reply.session as string
    return new RemoteSession(this.rpc, id, reply.info as MemoryInfo, reply.created === true, this.writable)
  }

  override async reset(_o: { signal: AbortSignal }): Promise<void> {
    throw new Error(READ_ONLY)
  }
}

/** A session the office opened on its memory, `id` its office-made id; `writable` when the job marks the memory so. */
class RemoteSession implements MemorySession {
  readonly #rpc: Rpc
  readonly #id: string
  readonly #writable: boolean
  readonly info: MemoryInfo
  readonly created: boolean

  constructor(rpc: Rpc, id: string, info: MemoryInfo, created: boolean, writable: boolean) {
    this.#rpc = rpc
    this.#id = id
    this.#writable = writable
    this.info = info
    this.created = created
  }

  async snapshot(): Promise<{ version: string; recall: Recall }> {
    const reply = await this.#request("memory_snapshot", {})
    return { version: reply.version as string, recall: reply.recall as Recall }
  }

  async call(tool: string, args: JsonObject, o: { signal: AbortSignal }): Promise<JsonObject> {
    const reply = await this.#request("memory_call", { tool, args }, { signal: o.signal })
    return reply.result as JsonObject
  }

  /** The office's outcome of change `c.id`, for a writable memory; else a refusal, as a cap's is, which writes
   *  nothing. The author isn't sent: the office's is the change's. */
  async apply(c: { id: string; change: JsonObject; author: Author; signal: AbortSignal }): Promise<Applied> {
    if (!this.#writable) return { ok: false, reason: READ_ONLY, current: null }
    const fields = { change_id: c.id, change: c.change }
    const reply = await this.#request("memory_apply", fields, { signal: c.signal, changeId: c.id })
    return reply.applied as Applied
  }

  /** The office's outcome of undoing change `o.changeId` as change `o.id`, for a writable memory; else a refusal. */
  async undo(o: { id: string; changeId: string; author: Author; signal: AbortSignal }): Promise<Applied> {
    if (!this.#writable) return { ok: false, reason: READ_ONLY, current: null }
    const fields = { change_id: o.id, undoes: o.changeId }
    const reply = await this.#request("memory_undo", fields, { signal: o.signal, changeId: o.id })
    return reply.applied as Applied
  }

  async erase(_o: { id: string; target: JsonObject; author: Author; signal: AbortSignal }): Promise<Erased> {
    throw new Error(READ_ONLY)
  }

  async history(_o: { limit: number }): Promise<ChangeEntry[]> {
    throw new Error(READ_ONLY)
  }

  async close(): Promise<void> {
    await this.#request("memory_close", {})
  }

  #request(type: RequestType, fields: Frame, options: RequestOptions = {}): Promise<Frame> {
    return request(this.#rpc, type, { session: this.#id, ...fields }, options)
  }
}

/** How a request is sent: the call's signal, and for a change, its id, which a `change_id_reused` reply names. */
type RequestOptions = { signal?: AbortSignal; changeId?: string }

/** Sends one memory request; rejects with the error yian's contract has for its reply (see `RemoteMemory`). */
async function request(rpc: Rpc, type: RequestType, fields: Frame, options: RequestOptions): Promise<Frame> {
  try {
    return await rpc.request(type, fields, { signal: options.signal })
  } catch (error) {
    if (error instanceof RemoteError) {
      if (error.code === "busy") throw new MemoryBusyError(error.message)
      if (error.code === "missing") throw new MemoryMissingError(error.message)
      if (error.code === "change_id_reused" && options.changeId !== undefined) {
        throw new ChangeIdReusedError(options.changeId)
      }
      if (error.code === "refused") {
        throw new ReportedToolError(error.message, { permanent: error.reply.permanent === true })
      }
      throw systemError(error.message)
    }
    if (error instanceof ChannelClosed) throw systemError(error.message)
    throw error
  }
}

/** A Node system error, as a memory throws for storage it can't reach. */
function systemError(message: string): Error {
  return Object.assign(new Error(message), { code: "EIO", syscall: "read" })
}
