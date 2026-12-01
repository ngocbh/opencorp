/** An SOP's notes, `sops/<name>/memory/` in the company clone, as yian's FileMemory with `MEMORY.md` as its index: every
 *  run of the SOP binds them as its `notes` memory, whichever employee runs it. A run reads them through its worker and
 *  changes them only through the office, which commits each change. */
import fs from "node:fs"
import path from "node:path"
import {
  type Applied,
  type Author,
  type ChangeEntry,
  type Erased,
  FileMemory,
  type FileMemoryOptions,
  MemoryBase,
  type MemoryContract,
  type MemoryInfo,
  type MemorySession,
  type Recall,
} from "@ngocbh/yian"
import type { JsonObject } from "@ngocbh/yian/run"
import { ReportedToolError } from "@ngocbh/yian/tools"
import { SopName } from "@opencorp/protocol"
import { errno } from "./flows.ts"
import { type CompanyGit, oneLine, repoBusy } from "./git.ts"

/** The notes' index file: yian's default, whose text is the run's recall. */
export const NOTES_INDEX = "MEMORY.md"

/**
 * The settings of every SOP's notes, the same in every company and at every pin: a run records them and refuses an
 * advance whose settings differ. They are yian's defaults, each given, so no `YIAN_FILE_MEMORY_*` or `YIAN_MEMORY_*`
 * variable changes one.
 */
export const NOTES_SETTINGS: Readonly<Omit<FileMemoryOptions, "root" | "id" | "index" | "scheduler">> = Object.freeze({
  maxFileChars: 100_000,
  maxRecallChars: 8_000,
  maxTotalChars: 1_000_000,
  maxHistoryChars: 1_000_000,
  maxFiles: 1_000,
  maxDepth: 4,
  maxReadChars: 20_000,
  maxResults: 100,
  maxUndo: 100,
  maxChangeIds: 10_000,
  lockTimeoutMs: 30_000,
})

/** `sops`, the SOP's folder or its notes folder is a symlink or not a folder, so the notes can't be read or written:
 *  yian's FileMemory would follow a symlink out of the repo. Its message names only repo paths. */
export class SopNotesUnreadable extends RangeError {
  override name = "SopNotesUnreadable"
}

/** What the model reads when a change finds the company repo busy: a person's merge, rebase or conflict, or a git lock
 *  that stays taken. */
const BUSY = "the company repo is busy; try again later"

/** Why a run can't erase the notes or list their history, and the office never resets them. */
const ONLY_CHANGES = "a run only reads and changes an SOP's notes; it can't erase them, list their history or reset them"

/** `notes(sops/<name>): <thread> (@<handle>)`, one line whatever the caller sent. */
export function notesMessage(name: string, thread: string, handle: string): string {
  return `notes(sops/${oneLine(name)}): ${oneLine(thread)} (@${oneLine(handle)})`
}

/** The member a change to a FileMemory wrote: its result's `path`; null for one that didn't apply, or whose path isn't
 *  a plain member path. A replayed change's outcome comes from the memory's journal, which a person may edit, so a
 *  path with an empty, `.` or `..` segment, or a NUL, is never committed. */
export function appliedMember(applied: Applied): string | null {
  const member = applied.ok ? applied.result.path : null
  if (typeof member !== "string" || member.includes("\0")) return null
  return member.split("/").every((part) => part !== "" && part !== "." && part !== "..") ? member : null
}

/**
 * `sops/<name>/memory/` in the company clone, as yian's FileMemory with `MEMORY.md` as its index, the identity
 * `sops/<name>` and `NOTES_SETTINGS`. The constructor does no I/O.
 *
 * A run binds `memory(thread)`. Its reads go to the FileMemory; each change or undo runs under the repo lock, after the
 * hand edits pending then are committed, and is committed alone, as `notes(sops/<name>): <thread> (@<author's
 * name>)`; a crash between a change and its commit, or a commit that fails, leaves a hand edit, which
 * `commitHandEdits` commits without the change's author, so a failed commit is logged. The change's id and author are
 * the caller's: the office's binding of the run, never the worker's word.
 */
export class GitSopNotes {
  readonly git: CompanyGit
  readonly name: string
  /** The notes folder's repo path, `sops/<name>/memory`. */
  readonly folder: string

  constructor(git: CompanyGit, name: string) {
    // The name is a path segment, so it is checked before any path is made from it.
    if (!SopName.safeParse(name).success) throw new RangeError(`not an SOP name: ${JSON.stringify(name)}`)
    this.git = git
    this.name = name
    this.folder = `sops/${name}/memory`
  }

  /** yian's FileMemory on the notes folder; with `make`, the missing folders on its path are made first, each a real
   *  folder. Throws `SopNotesUnreadable` when `sops`, the SOP's folder or the notes folder is a symlink or not a
   *  folder, or the root FileMemory resolved isn't the notes folder: FileMemory resolves its root, so it would follow
   *  a symlink elsewhere, one swapped in after the check too. */
  fileMemory({ make = false }: { make?: boolean } = {}): FileMemory {
    this.#checkFolders(make)
    const memory = new FileMemory({
      root: path.join(this.git.root, this.folder),
      id: `sops/${this.name}`,
      index: NOTES_INDEX,
      ...NOTES_SETTINGS,
    })
    if (memory.root !== this.#realFolder()) throw this.#elsewhere()
    return memory
  }

  /** The notes as the memory one run of the SOP binds, `thread` naming the run's session in each commit. Its folders
   *  are checked as each run opens it, and again before each change. */
  memory(thread: string): MemoryBase {
    return new NotesFolder(this, thread)
  }

  /**
   * Runs `change`, change `id` or an undo of the notes, under the repo lock once pending hand edits are committed,
   * then commits the member it wrote, if any, as `thread`'s change by `author`; returns the change's outcome. A commit
   * that fails after the change leaves it on disk for `commitHandEdits`, and is logged with the change's id, author
   * and thread: the change happened, so the caller hears it did.
   *
   * Throws `SopNotesUnreadable`, before the change or its commit, for a folder that isn't one or a notes folder that
   * resolves elsewhere; and, while a human's operation is in progress, the notes have an unresolved conflict or a git
   * lock stays taken, a `ReportedToolError` the model reads, which isn't permanent: the same change may apply later.
   */
  async committed(
    change: () => Promise<Applied>,
    { id, author, thread }: { id: string; author: Author; thread: string },
  ): Promise<Applied> {
    try {
      return await this.git.locked(async (locked) => {
        await locked.refuseBusy([this.folder])
        // Before, so nothing under a symlinked folder is taken for a hand edit; after, for one swapped in meanwhile.
        this.#checkFolders(false)
        await locked.commitHandEdits()
        this.#checkFolders(false)
        this.#checkRoot()
        const applied = await change()
        const member = appliedMember(applied)
        if (member !== null) {
          this.#checkRoot()
          try {
            await locked.commit([`${this.folder}/${member}`], notesMessage(this.name, thread, author.name))
          } catch (error) {
            this.#uncommitted(id, author, thread, error)
          }
        }
        return applied
      })
    } catch (error) {
      if (repoBusy(error) === null) throw error
      throw new ReportedToolError(BUSY, { permanent: false, cause: error })
    }
  }

  /** The notes folder's path in the clone with every symlink above the clone resolved: the root FileMemory must
   *  resolve, since nothing under the clone may be a symlink. */
  #realFolder(): string {
    return path.join(fs.realpathSync(this.git.root), this.folder)
  }

  #elsewhere(): SopNotesUnreadable {
    return new SopNotesUnreadable(`${this.folder} resolves to another folder through a symlink`)
  }

  /** `SopNotesUnreadable` unless the notes folder resolves to itself: no symlink on its path now. */
  #checkRoot(): void {
    let real: string
    try {
      real = fs.realpathSync(path.join(this.git.root, this.folder))
    } catch (error) {
      if (errno(error) === "ENOENT" || errno(error) === "ENOTDIR") throw new SopNotesUnreadable(`${this.folder} is gone`)
      throw error
    }
    if (real !== this.#realFolder()) throw this.#elsewhere()
  }

  /** Logs that change `id` by `author` in `thread` stays uncommitted after `error`, naming no path below the SOP's
   *  folder and nothing the change holds: the hand-edit sweep commits it later, without its author. */
  #uncommitted(id: string, author: Author, thread: string, error: unknown): void {
    const run = author.run === undefined ? "" : ` of run ${JSON.stringify(author.run)}`
    const by = `${author.kind} ${JSON.stringify(author.name)}${run}`
    const kind = error instanceof Error && /^[A-Za-z]\w{0,63}$/.test(error.name) ? error.name : "Error"
    this.git.log(`notes(sops/${this.name}): change ${JSON.stringify(id)} by ${by} in ${JSON.stringify(thread)} stays`
      + ` uncommitted (${kind}); the hand-edit sweep commits it without its author`)
  }

  /** `SopNotesUnreadable` if `sops`, the SOP's folder or the notes folder is a symlink or not a folder; the first
   *  missing one ends the check, unless `make`, which makes each missing one in turn. */
  #checkFolders(make: boolean): void {
    for (const rel of ["sops", `sops/${this.name}`, this.folder]) {
      const abs = path.join(this.git.root, rel)
      if (make) {
        try {
          // One level at a time, each after its parent was found a real folder: mkdir never follows a symlink at
          // the path it makes.
          fs.mkdirSync(abs)
        } catch (error) {
          if (errno(error) !== "EEXIST") throw error
        }
      }
      const st = lstatIfExists(abs)
      if (st === null) return
      if (st.isSymbolicLink()) throw new SopNotesUnreadable(`${rel} is a symlink, not a folder`)
      if (!st.isDirectory()) throw new SopNotesUnreadable(`${rel} is not a folder`)
    }
  }
}

/** The notes bound to one run: yian's FileMemory, opened once its folders are checked (and, for a new run, made). The
 *  office never resets them. */
class NotesFolder extends MemoryBase {
  static override readonly contract: MemoryContract = FileMemory.contract

  constructor(
    readonly store: GitSopNotes,
    readonly thread: string,
  ) {
    super()
  }

  override async open(o: {
    create: boolean
    itemType: JsonObject | null
    signal: AbortSignal
  }): Promise<MemorySession> {
    const session = await this.store.fileMemory({ make: o.create }).open(o)
    return new NotesSession(this.store, this.thread, session)
  }

  override async reset(_o: { signal: AbortSignal }): Promise<void> {
    throw new Error(ONLY_CHANGES)
  }
}

/** A run's session on the notes: FileMemory's reads, and its changes and undos committed by `GitSopNotes.committed`;
 *  an erase and the history are refused. */
class NotesSession implements MemorySession {
  constructor(
    readonly store: GitSopNotes,
    readonly thread: string,
    readonly inner: MemorySession,
  ) {}

  get info(): MemoryInfo {
    return this.inner.info
  }

  get created(): boolean {
    return this.inner.created
  }

  snapshot(): Promise<{ version: string; recall: Recall }> {
    return this.inner.snapshot()
  }

  call(tool: string, args: JsonObject, o: { signal: AbortSignal }): Promise<JsonObject> {
    return this.inner.call(tool, args, o)
  }

  apply(c: { id: string; change: JsonObject; author: Author; signal: AbortSignal }): Promise<Applied> {
    return this.store.committed(() => this.inner.apply(c), { id: c.id, author: c.author, thread: this.thread })
  }

  undo(o: { id: string; changeId: string; author: Author; signal: AbortSignal }): Promise<Applied> {
    return this.store.committed(() => this.inner.undo(o), { id: o.id, author: o.author, thread: this.thread })
  }

  async erase(_o: { id: string; target: JsonObject; author: Author; signal: AbortSignal }): Promise<Erased> {
    throw new Error(ONLY_CHANGES)
  }

  async history(_o: { limit: number }): Promise<ChangeEntry[]> {
    throw new Error(ONLY_CHANGES)
  }

  close(): Promise<void> {
    return this.inner.close()
  }
}

/** `fs.lstatSync(file)`, or null if it doesn't exist. */
function lstatIfExists(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file)
  } catch (error) {
    if (errno(error) === "ENOENT" || errno(error) === "ENOTDIR") return null
    throw error
  }
}
