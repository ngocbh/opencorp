/** A person's message to a harness instrument: the images it carries, and the user message its transcript shows. */
import { type FilePart, type Message, now, type Part } from "@opencorp/protocol"
import { newId } from "../../util/ids.ts"

/** An image sent with a message, already checked: its bytes, its kind and its sender's name for it. */
export interface SentImage {
  readonly bytes: Uint8Array
  readonly mime: string
  readonly name: string | null
}

/** How an image is named where only text goes: the record, and a message of images alone, which the harness reads
 *  inside its author's label. */
export function imageLabel(name: string | null): string {
  return name === null ? "[image]" : `[image: ${name}]`
}

/** `author`'s message in session `sessionId`'s transcript: its text, none for a message of images alone, then a file
 *  part per image. An instrument session keeps only the live turn, so nothing behind a file part can be read back:
 *  its path is the image's name, which the clients show, and it is never fetched, as only a message still unread is. */
export function userMessage(
  sessionId: string,
  text: string,
  author: string | null,
  images: readonly SentImage[],
): Message {
  const files = images.map(
    (image): FilePart => ({
      id: newId(),
      type: "file",
      path: image.name ?? "image",
      mime: image.mime,
      name: image.name,
      size: image.bytes.length,
      missing: false,
    }),
  )
  const parts: Part[] = text === "" && files.length > 0 ? files : [{ id: newId(), type: "text", text }, ...files]
  return { id: newId(), session_id: sessionId, role: "user", author, unread: false, parts, created_at: now() }
}

/** The text a harness reads of a message: its own, or for a message of images alone their labels, so that it still
 *  reads inside its author's label. */
export function harnessText(text: string | null, images: readonly SentImage[]): string {
  return text !== null && text !== "" ? text : images.map((image) => imageLabel(image.name)).join("\n")
}
