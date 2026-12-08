/**
 * The office's image resizer: Photon (`normalize.ts`) on the resizer's thread (`thread.ts`), one image at a time. The
 * thread ends after IDLE_MS without an image, since Photon's heap can hold hundreds of MB after a big one; the next
 * image starts another. A thread that fails an image (a WASM panic, or it died) is dropped, and that image is
 * `"unavailable"`. If the thread can't start, Photon runs on the daemon's thread from then on; if Photon can't load
 * there either, every image is `"unavailable"`. Each of those two is logged once. Ported from OpenCode's
 * `packages/core/src/image/photon.ts`.
 */
import { Worker } from "node:worker_threads"
import { threadEntry } from "../../../platform.ts"
import { errorName } from "../../worker/rpc.ts"
import type { Fitted, ImageMime, Limits, Resizer } from "../attachments.ts"
import { loadPhoton, normalize, type Photon } from "./normalize.ts"
import type { Request } from "./thread.ts"

/** How long the thread stays without an image before it ends, in milliseconds. */
export const IDLE_MS = 10_000

/** Shrinks images with Photon; see the module's doc. */
export class PhotonResizer implements Resizer {
  readonly #spawn: () => Worker
  readonly #load: () => Promise<Photon>
  readonly #idleMs: number
  readonly #log: (line: string) => void
  #turn: Promise<unknown> = Promise.resolve()
  #thread: Worker | undefined
  #idle: ReturnType<typeof setTimeout> | undefined
  #onThread = true
  #photon: Promise<Photon> | undefined

  constructor({
    spawn = () => new Worker(threadEntry("image_resizer")),
    load = loadPhoton,
    idleMs = IDLE_MS,
    log,
  }: {
    spawn?: () => Worker
    load?: () => Promise<Photon>
    idleMs?: number
    log: (line: string) => void
  }) {
    this.#spawn = spawn
    this.#load = load
    this.#idleMs = idleMs
    this.#log = log
  }

  fit(bytes: Uint8Array, mime: ImageMime, limits: Limits): Promise<Fitted | "unavailable"> {
    const run = this.#turn.then(() => this.#fit({ bytes, mime, limits }))
    this.#turn = run.catch(() => {})
    return run
  }

  async #fit(request: Request): Promise<Fitted | "unavailable"> {
    if (this.#onThread) {
      clearTimeout(this.#idle)
      let thread = this.#thread
      if (thread === undefined) {
        try {
          thread = await this.#start()
        } catch (error) {
          this.#onThread = false
          this.#log(`the image resizer's thread can't start (${errorName(error)}); images are resized on this thread`)
          return this.#inProcess(request)
        }
      }
      try {
        const fitted = await this.#ask(thread, request)
        this.#idle = setTimeout(() => this.#drop(thread), this.#idleMs)
        // An idle thread never holds the daemon open.
        this.#idle.unref()
        return fitted
      } catch (error) {
        // Photon's heap may be broken, or the thread is still busy with a reply no one would read.
        this.#drop(thread)
        this.#log(`the image resizer's thread failed an image (${errorName(error)})`)
        return "unavailable"
      }
    }
    return this.#inProcess(request)
  }

  /** A new thread, once it says Photon loaded; a thread that never gets there is ended. */
  async #start(): Promise<Worker> {
    const thread = this.#spawn()
    try {
      await new Promise<void>((resolve, reject) => {
        thread.once("message", () => resolve())
        thread.once("error", reject)
        thread.once("exit", (code) => reject(new Error(`the thread exited with code ${code}`)))
      })
    } catch (error) {
      void thread.terminate()
      throw error
    }
    thread.unref()
    const forget = () => {
      if (this.#thread === thread) this.#thread = undefined
    }
    thread.on("error", forget).once("exit", forget)
    this.#thread = thread
    return thread
  }

  /** What `thread` makes of `request`; rejects when it fails or ends first. Held open only while it works. */
  #ask(thread: Worker, request: Request): Promise<Fitted> {
    return new Promise((resolve, reject) => {
      // The thread's one "ready" came before any request.
      const reply = (message: Fitted) => {
        cleanup()
        resolve(message)
      }
      const fail = (error: Error) => {
        cleanup()
        reject(error)
      }
      const exit = (code: number) => fail(new Error(`the thread exited with code ${code}`))
      const cleanup = () => {
        thread.off("message", reply).off("messageerror", fail).off("error", fail).off("exit", exit)
        thread.unref()
      }
      thread.on("message", reply).on("messageerror", fail).on("error", fail).on("exit", exit)
      thread.ref()
      thread.postMessage(request)
    })
  }

  #drop(thread: Worker): void {
    if (this.#thread === thread) this.#thread = undefined
    void thread.terminate()
  }

  async #inProcess({ bytes, mime, limits }: Request): Promise<Fitted | "unavailable"> {
    let photon: Photon
    try {
      photon = await (this.#photon ??= this.#loadOnce())
    } catch {
      return "unavailable"
    }
    try {
      return normalize(photon, bytes, mime, limits)
    } catch (error) {
      this.#log(`Photon failed an image (${errorName(error)})`)
      return "unavailable"
    }
  }

  async #loadOnce(): Promise<Photon> {
    try {
      return await this.#load()
    } catch (error) {
      this.#log(`Photon can't load (${errorName(error)}); images over the limits aren't resized`)
      throw error
    }
  }
}
