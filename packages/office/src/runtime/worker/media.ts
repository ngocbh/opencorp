/** The media files of a worker's run: a message's images written or copied into the run's `media` folder before it is
 *  sent, since yian refuses a message holding media inline and its log keeps only the reference. */
import fs from "node:fs"
import path from "node:path"
import { copyRunMedia, FileRef, writeRunMedia } from "@ngocbh/yian/run"
import { errorName } from "./rpc.ts"

/** A media file of a run, as a `send`'s reply lists it: its uri in the run's folder, its mime, its sender's name. */
export interface StoredFile {
  uri: string
  mime: string
  name: string | null
}

/** A message as the run can hold it, and the file of each of its media parts, in order. */
export interface Stored {
  event: unknown
  files: StoredFile[]
}

type Part = Record<string, unknown>

/** What the model reads in place of an image whose file is gone. */
const GONE = "[image unavailable: its file is gone]"

/** `event`'s parts when it is a message with parts, else null. */
function partsOf(event: unknown): Part[] | null {
  const parts = (event as { parts?: unknown } | null)?.parts
  return typeof event === "object" && event !== null && Array.isArray(parts) ? (parts as Part[]) : null
}

/** Whether `part` is a media part that names a file rather than carrying its bytes. */
function heldFile(part: Part): boolean {
  return part?.type === "media" && typeof part.data !== "string"
}

/** The run's `FileRef` for `file`, a media part's `file` as JSON or as a `FileRef`. */
const fileRef = (file: unknown) => new FileRef(file as ConstructorParameters<typeof FileRef>[0])

/** `event` without its images whose files are gone from the run whose log is `from`, a note for each ahead of its other
 *  parts, since a chat shows a message's last text as what its person wrote; `event` itself when none is gone. */
export function noteGone(event: unknown, from: string): unknown {
  const parts = partsOf(event)
  const gone = (part: Part) => heldFile(part) && !fs.existsSync(path.join(path.dirname(from), fileRef(part.file).uri))
  const notes = (parts ?? []).filter(gone).map(() => ({ type: "text", text: GONE }))
  if (parts === null || notes.length === 0) return event
  return { ...(event as object), parts: [...notes, ...parts.filter((part) => !gone(part))] }
}

/**
 * The media of the run at `log`. Each file of another run is copied in once, so a send whose files were copied ahead
 * (`copy`) is stored at once: a delivery applied as the run goes live commits in that tick, before the run can rest.
 */
export class RunMedia {
  readonly #log: string
  /** The files copied in, by `<from log>\n<uri>`. */
  readonly #copied = new Set<string>()

  constructor(log: string) {
    this.#log = log
  }

  /** Copies in the file of each media part of `messages`, of the run whose log is `from`, ahead of their sends; the
   *  type of each error that kept one out, which its send then meets again. */
  async copy(messages: readonly unknown[], from: string): Promise<string[]> {
    const errors: string[] = []
    for (const part of messages.flatMap((message) => partsOf(message) ?? [])) {
      if (!heldFile(part)) continue
      try {
        await this.#copyIn(part, from)
      } catch (error) {
        errors.push(errorName(error))
      }
    }
    return errors
  }

  /** `history`'s turns with each media part's file copied in from the run whose log is `from`, and each part whose
   *  file can't be copied replaced by a note, since yian reads every history image for each model call; the type of
   *  each error that kept one out. */
  async seed<T>(history: readonly (readonly T[])[], from: string): Promise<{ history: T[][]; errors: string[] }> {
    const errors: string[] = []
    const part = async (part: Part): Promise<Part> => {
      if (!heldFile(part)) return part
      try {
        await this.#copyIn(part, from)
        return part
      } catch (error) {
        errors.push(errorName(error))
        return { type: "text", text: GONE }
      }
    }
    const message = async (message: T): Promise<T> => {
      const parts = partsOf(message)
      if (parts === null) return message
      const kept: Part[] = []
      for (const each of parts) kept.push(await part(each))
      return { ...message, parts: kept }
    }
    const turns: T[][] = []
    for (const turn of history) {
      const messages: T[] = []
      for (const each of turn) messages.push(await message(each))
      turns.push(messages)
    }
    return { history: turns, errors }
  }

  /**
   * `event` as the run can hold it, when it is a message: each media part's base64 `data` written into the run's
   * `media` folder, and its `file`, of the run whose log is `from`, copied in when that is another run. Returns at once
   * unless a file must still be copied. Throws (or rejects) as yian's writer or copy does.
   */
  store(event: unknown, from: string): Stored | Promise<Stored> {
    const parts = partsOf(event)
    if (parts === null) return { event, files: [] }
    const missing = parts.filter((part) => heldFile(part) && !this.#has(part, from))
    if (missing.length === 0) return this.#stored(event as object, parts)
    return (async () => {
      for (const part of missing) await this.#copyIn(part, from)
      return this.#stored(event as object, parts)
    })()
  }

  #has(part: Part, from: string): boolean {
    return from === this.#log || this.#copied.has(`${from}\n${fileRef(part.file).uri}`)
  }

  async #copyIn(part: Part, from: string): Promise<void> {
    if (this.#has(part, from)) return
    const file = fileRef(part.file)
    await copyRunMedia(file, from, this.#log)
    this.#copied.add(`${from}\n${file.uri}`)
  }

  /** `event` with each media part's file in the run, which holds every one it names. */
  #stored(event: object, parts: Part[]): Stored {
    const files: StoredFile[] = []
    const stored = parts.map((part) => {
      if (part?.type !== "media" || typeof part.mime !== "string") return part
      const { data, file: given, ...rest } = part
      const file =
        typeof data === "string" ? writeRunMedia(this.#log, Buffer.from(data, "base64"), part.mime) : fileRef(given)
      files.push({ uri: file.uri, mime: part.mime, name: typeof part.name === "string" ? part.name : null })
      return { ...rest, file }
    })
    return { event: { ...event, parts: stored }, files }
  }
}
