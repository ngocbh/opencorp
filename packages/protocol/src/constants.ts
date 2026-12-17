import { RulePattern } from "./schemas/rules"

/** The office's own name: its own connection, set up at onboarding, and the driver of the runs the office starts itself. */
export const OFFICE = "office"

/** Whether `message` is an instrument's note to the agent about the agent's own work, such as a command of its that
 *  ended: a user message the office marks with the instrument it is about (`instrument`), never told by its author.
 *  Its first line says what happened; clients show that line, which opens to the whole note. */
export function isInstrumentNote(message: {
  readonly role: string
  readonly instrument?: { readonly id: string; readonly name: string } | null
}): boolean {
  return message.role === "user" && message.instrument != null
}

/** How long, in ms, a pairing code HQ mints stays valid: HQ refuses it after, and `opencorp hq` deletes the code's
 *  redirect file then. */
export const PAIR_CODE_TTL_MS = 5 * 60_000

/** An approval card's Yes options, as the office offers and reads them and its clients pick them: Yes; with rules to
 *  add, "don't ask again this session" for those rules; and "always" for them, saved to agent `handle`'s rules file
 *  (a host to its person.yaml), where the card's approver may save them. */
export const APPROVAL_YES = "Yes"
export const approvalSessionOption = (rules: readonly string[]) =>
  `Yes, and don't ask again this session for: ${rules.join(", ")}`
export const approvalAlwaysOption = (rules: readonly string[], handle: string) =>
  `Yes, and always allow for @${handle}: ${rules.join(", ")}`
/** The No of a card that asks for no words with it: a host's. It offers no plain Yes. */
export const APPROVAL_NO = "No"

/** `pattern`'s words, or null when it isn't a `RulePattern` (the empty pattern has no words). Rules match by these
 *  words alone, so a pattern no rules file could hold matches nothing. */
export function ruleWords(pattern: string): string[] | null {
  if (pattern === "") return []
  return RulePattern.safeParse(pattern).success ? pattern.split(" ") : null
}

/** The most an SOP thread's result holds, in UTF-8 bytes: the office cuts a longer one to fit, with a note. */
export const SOP_RESULT_BYTES = 64 * 1024

/** `sop`'s name: its own, or else its flow file's stem (the file name without its last extension), whatever that
 *  holds; the office's lint reports a stem that isn't a `SopName`. A filling's entry holds its id as its own, as the
 *  office's loader reads it. */
export function sopName(sop: { readonly flow: string; readonly name?: string | null }): string {
  if (sop.name != null) return sop.name
  const file = sop.flow.slice(sop.flow.lastIndexOf("/") + 1)
  const dot = file.lastIndexOf(".")
  return dot > 0 ? file.slice(0, dot) : file
}

/** The most characters of an image's name a send carries. */
export const MAX_ATTACHMENT_NAME = 255

/** The most images one send carries. */
export const MAX_ATTACHMENTS = 20

/** The most bytes of images one send carries, decoded, all its images together. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

/** The most base64 an image may be after the office resizes it, and the limit when it can't. */
export const MAX_IMAGE_BASE64 = 5 * 1024 * 1024

/** The most pixels on a side of an image after the office resizes it. */
export const MAX_IMAGE_SIDE = 2000

/** The most pixels an image may hold: the office refuses a larger one before it decodes it. */
export const MAX_IMAGE_PIXELS = 50_000_000

/** How many characters `bytes` bytes take as padded base64. */
export function base64Size(bytes: number): number {
  return 4 * Math.ceil(bytes / 3)
}
