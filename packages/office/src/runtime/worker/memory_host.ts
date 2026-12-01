/** The office's end of a worker's memories: the memories its job names, and the sessions the worker opens on them. */
import { randomUUID } from "node:crypto"
import type { Author, MemoryBase, MemorySession } from "@ngocbh/yian"
import type { JsonObject } from "@ngocbh/yian/run"
import { repr } from "../../util/redact.ts"
import type { Frame } from "./channel.ts"

/** A worker's memory request, by its frame type `memory_<op>`: `open` names a memory of the job; the others name the
 *  session `open` made. A worker reads every memory; `apply` (a change) and `undo` change only one the office bound
 *  writable, and carry neither an author nor a whole change id: the office's binding gives both. */
export type MemoryRequest =
  | { op: "open"; memory: string; create: boolean; itemType: JsonObject | null }
  | { op: "snapshot"; session: string }
  | { op: "call"; session: string; tool: string; args: JsonObject }
  | { op: "apply"; session: string; changeId: string; change: JsonObject }
  | { op: "undo"; session: string; changeId: string; undoes: string }
  | { op: "close"; session: string }

/** How the office lets a worker change a memory it binds: every change is `author`'s, and its change id is
 *  `<changePrefix>/<the id the worker sent>`. The prefix, such as the run's id, holds no `/`, so the first `/` ends it
 *  and a worker names only its own run's changes. */
export interface MemoryWrites {
  readonly author: Author
  readonly changePrefix: string
}

/** Why a request names a memory the office doesn't serve; the same text whether the job or the host refuses it. */
export function noMemory(name: string): string {
  return `no memory named ${repr(name)}`
}

/** An open session, the memory it is on, the names of that memory's read tools, and how it may be changed, if it may. */
interface Opened {
  readonly memory: string
  readonly session: MemorySession
  readonly reads: ReadonlySet<string>
  readonly writes: MemoryWrites | null
}

/**
 * The office's end of one worker's memories: `memories` by name, and the sessions the worker opened on them, each by
 * an id the office made. A worker may hold one session on each memory at a time (a run call opens each once), take its
 * snapshot, call its read tools and close it. It may change, or undo a change of, only a memory `writes` names, as the
 * author and under the change id prefix given there, whatever its request says. `answer` runs one request; `close`
 * closes the sessions open, once the worker is gone or has moved on to other handlers.
 */
export class MemoryHost {
  readonly memories: Readonly<Record<string, MemoryBase>>
  readonly #writes: ReadonlyMap<string, MemoryWrites>
  readonly #sessions = new Map<string, Opened>()
  /** Aborts the calls in flight when `close` runs; a fresh one serves the requests after. */
  #live = new AbortController()

  /** Throws a RangeError when `writes` names a memory `memories` doesn't, or gives a change id prefix that is empty or
   *  holds a `/`: either would let a worker name another run's changes. */
  constructor(memories: Record<string, MemoryBase> = {}, writes: Record<string, MemoryWrites> = {}) {
    this.memories = { ...memories }
    const bound = new Map<string, MemoryWrites>()
    for (const [name, { author, changePrefix }] of Object.entries(writes)) {
      const refused = `can't bind ${repr(name)} writable`
      if (!Object.hasOwn(this.memories, name)) throw new RangeError(`${refused}: no memory of that name`)
      if (typeof changePrefix !== "string" || changePrefix === "" || changePrefix.includes("/")) {
        throw new RangeError(`${refused}: its change ids need a prefix with no /`)
      }
      bound.set(name, Object.freeze({ author: Object.freeze({ ...author }), changePrefix }))
    }
    this.#writes = bound
  }

  /** Runs `request` and returns its reply's fields. Throws what the memory or its session throws, and an Error for
   *  a memory, a session or a read tool it doesn't have, a second session on one memory, or a change or undo of a
   *  memory it didn't bind writable. */
  async answer(request: MemoryRequest): Promise<Frame> {
    const { signal } = this.#live
    switch (request.op) {
      case "open": {
        const memory = this.#memory(request.memory)
        this.#checkClosed(request.memory)
        const contract = (memory.constructor as typeof MemoryBase).contract
        const reads = new Set(contract.tools.filter((tool) => !tool.write).map((tool) => tool.name))
        const session = await memory.open({ create: request.create, itemType: request.itemType, signal })
        try {
          // The worker went while the memory opened, or another open of it got in first.
          signal.throwIfAborted()
          this.#checkClosed(request.memory)
        } catch (error) {
          await session.close()
          throw error
        }
        const id = randomUUID()
        const writes = this.#writes.get(request.memory) ?? null
        this.#sessions.set(id, { memory: request.memory, session, reads, writes })
        return { session: id, info: session.info, created: session.created }
      }
      case "snapshot": {
        const { version, recall } = await this.#opened(request.session).session.snapshot()
        return { version, recall }
      }
      case "call": {
        const { session, reads } = this.#opened(request.session)
        if (!reads.has(request.tool)) throw new Error(`no read tool ${repr(request.tool)}`)
        return { result: await session.call(request.tool, request.args, { signal }) }
      }
      case "apply": {
        const { session, writes } = this.#writable(request.session)
        const id = `${writes.changePrefix}/${request.changeId}`
        return { applied: await session.apply({ id, change: request.change, author: { ...writes.author }, signal }) }
      }
      case "undo": {
        const { session, writes } = this.#writable(request.session)
        const ours = (id: string) => `${writes.changePrefix}/${id}`
        const undo = { id: ours(request.changeId), changeId: ours(request.undoes), author: { ...writes.author } }
        return { applied: await session.undo({ ...undo, signal }) }
      }
      case "close": {
        const { session } = this.#opened(request.session)
        this.#sessions.delete(request.session)
        await session.close()
        return {}
      }
    }
  }

  /** Aborts the calls in flight and closes every session open; never rejects. Later requests are served afresh. */
  async close(): Promise<void> {
    this.#live.abort(new Error("the worker is gone"))
    this.#live = new AbortController()
    const sessions = [...this.#sessions.values()]
    this.#sessions.clear()
    await Promise.allSettled(sessions.map((open) => open.session.close()))
  }

  #memory(name: string): MemoryBase {
    if (!Object.hasOwn(this.memories, name)) throw new Error(noMemory(name))
    return this.memories[name]!
  }

  /** Throws when the worker holds a session on the memory `name`. */
  #checkClosed(name: string): void {
    for (const open of this.#sessions.values()) {
      if (open.memory === name) throw new Error(`memory ${repr(name)} is open already`)
    }
  }

  #opened(id: string): Opened {
    const opened = this.#sessions.get(id)
    if (opened === undefined) throw new Error("no such memory session")
    return opened
  }

  /** The session `id`, on a memory the office bound writable; throws for any other. */
  #writable(id: string): Opened & { readonly writes: MemoryWrites } {
    const opened = this.#opened(id)
    if (opened.writes === null) throw new Error(`memory ${repr(opened.memory)} is read-only`)
    return opened as Opened & { readonly writes: MemoryWrites }
  }
}
