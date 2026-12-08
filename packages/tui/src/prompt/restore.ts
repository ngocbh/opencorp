import { type Attachment, MAX_ATTACHMENTS } from "@opencorp/protocol"
import { promptOffsetWidth } from "./display"
import type { PromptFilePart, PromptInfo, PromptSpan } from "./history"

/** An image read back for the prompt, as the office gives it. */
export type RestoredImage = Required<Attachment>

/** An image of a message put back in the prompt, as its read ended: read back, its file `gone`, or a read that
 *  `failed` for any other reason. */
export type ImageRead = RestoredImage | "gone" | "failed"

const PLACEHOLDER = /\[Image (\d+)\]/g

/** The number of each pasted image of `prompt`, as its `[Image N]` shows it. */
export function imageNumbers(prompt: PromptInfo): number[] {
  return prompt.parts
    .filter((part) => part.type === "file" && part.url.startsWith("data:"))
    .map((part) => Number(/^\[Image (\d+)\]$/.exec(part.source?.text.value ?? "")?.[1] ?? 0))
}

/** `parts` with each placeholder moved `by` columns along. */
export function shifted(parts: PromptInfo["parts"], by: number): PromptInfo["parts"] {
  return parts.map((part) => {
    const span = part.source?.text
    if (!part.source || !span) return part
    return { ...part, source: { ...part.source, text: { ...span, start: span.start + by, end: span.end + by } } }
  }) as PromptInfo["parts"]
}

/**
 * The text of a message taken back, with its images, in the order of its file parts (`gone` or `failed` for one that
 * isn't restored), as prompt content to go beside a prompt whose images are numbered `held`. The `k`th `[Image N]` of
 * the text gets the `k`th image, since the person may have edited the text around it and numbers can skip. A number
 * `held` or an earlier placeholder has already is renumbered one past the highest, as a paste numbers one; an image
 * left with no placeholder goes at the end under a new one. A placeholder whose image isn't restored stays as text.
 * Images past the room `MAX_ATTACHMENTS` leaves stay out too, counted in `unattached`.
 */
export function restoredPrompt(
  text: string,
  images: readonly ImageRead[],
  held: readonly number[],
): { input: string; parts: PromptFilePart[]; unattached: number } {
  const taken = new Set(held)
  const fresh = () => Math.max(0, ...taken) + 1
  const room = MAX_ATTACHMENTS - held.length
  const parts: PromptFilePart[] = []
  let unattached = 0
  let input = ""
  const attach = (image: RestoredImage, number: number) => {
    taken.add(number)
    const value = `[Image ${number}]`
    const start = promptOffsetWidth(input)
    input += value
    parts.push(filePart(image, { start, end: start + promptOffsetWidth(value), value }))
  }
  const fits = (image: ImageRead): image is RestoredImage => {
    if (typeof image === "string") return false
    if (parts.length < room) return true
    unattached++
    return false
  }

  let last = 0
  let k = 0
  for (const match of text.matchAll(PLACEHOLDER)) {
    if (k >= images.length) break
    const image = images[k++]!
    const shown = Number(match[1])
    if (!fits(image)) {
      taken.add(shown)
      continue
    }
    input += text.slice(last, match.index)
    attach(image, taken.has(shown) ? fresh() : shown)
    last = match.index + match[0].length
  }
  input += text.slice(last)
  for (const image of images.slice(k)) {
    if (!fits(image)) continue
    if (input) input += " "
    attach(image, fresh())
  }
  return { input, parts, unattached }
}

function filePart(image: RestoredImage, span: PromptSpan): PromptFilePart {
  return {
    type: "file",
    mime: image.mime,
    ...(image.name !== null && { filename: image.name }),
    url: `data:${image.mime};base64,${image.data}`,
    source: { type: "file", path: image.name ?? "image", text: span },
  }
}
