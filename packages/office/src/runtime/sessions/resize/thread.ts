/**
 * The image resizer's thread: it loads Photon, says `"ready"`, then answers each request with what `normalize` made of
 * it, one at a time.
 */
import { parentPort } from "node:worker_threads"
import type { Fitted, ImageMime, Limits } from "../attachments.ts"
import { loadPhoton, normalize } from "./normalize.ts"

/** One image to fit. */
export interface Request {
  bytes: Uint8Array
  mime: ImageMime
  limits: Limits
}

/** What the thread posts: `"ready"` once Photon loaded, then one `Fitted` per request. */
export type Reply = "ready" | Fitted

const port = parentPort
if (port) {
  void loadPhoton().then((photon) => {
    port.on("message", ({ bytes, mime, limits }: Request) => {
      port.postMessage(normalize(photon, bytes, mime, limits) satisfies Reply)
    })
    port.postMessage("ready" satisfies Reply)
  })
}
