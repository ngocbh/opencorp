import { MAX_ATTACHMENT_NAME } from "@opencorp/protocol"

/** The longest extension kept when a name is cut, dot included. */
const MAX_EXTENSION = 16

/** `name` cut to what the office takes for an image's name, keeping its short extension and cutting the stem. */
export function attachmentName(name: string): string {
  if (name.length <= MAX_ATTACHMENT_NAME) return name
  const dot = name.lastIndexOf(".")
  const extension = dot > 0 && name.length - dot <= MAX_EXTENSION ? name.slice(dot) : ""
  return name.slice(0, MAX_ATTACHMENT_NAME - extension.length) + extension
}
