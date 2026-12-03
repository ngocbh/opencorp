// What HQ's forms for SOP threads need beyond the shared form model (@opencorp/client's formFields and formValue): a
// typed inbox's form, what a blank field shows, the folder a start prefills, and where text for a text inbox goes.
import { formFields, type FormField } from "@opencorp/client"
import type { PromptRequest, Session, ThreadInbox, ThreadInboxes } from "@opencorp/protocol"

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

/** A typed inbox's form: its fields, and `item`, the inbox's item from the value they make (`formValue`). A record
 *  takes its own fields; any other item type is one field, named by the inbox, whose value is the item. */
export function itemForm(inbox: Pick<ThreadInbox, "name" | "items">): {
  fields: FormField[]
  item: (value: Record<string, unknown>) => unknown
} {
  const items = inbox.items ?? {}
  if (isObject(items.properties)) return { fields: formFields(items), item: (value) => value }
  // The item's own schema as the one property of a record, its $defs at the root, where formFields reads them.
  const { $defs, ...schema } = items
  const record = { type: "object", properties: { [inbox.name]: schema }, required: [inbox.name], $defs }
  return { fields: formFields(record), item: (value) => value[inbox.name] }
}

/** A field's default as it shows, or null when blank gives none: no default, or null. */
const defaultOf = (field: FormField) =>
  field.default === undefined || field.default === null
    ? null
    : typeof field.default === "string"
      ? field.default
      : JSON.stringify(field.default)

/** What a blank text, number or JSON field shows: its default, else for JSON the shape it takes, else nothing. */
export function placeholderOf(field: FormField): string {
  const given = defaultOf(field)
  return given === null ? (field.hint ?? "") : `Default: ${given}`
}

/** The blank option of a choice (a boolean among them): one must be picked when it must be filled; else blank leaves
 *  it to its default, or to none. */
export function blankChoice(field: FormField): string {
  if (field.required) return "Pick one"
  const given = defaultOf(field)
  return given === null ? "None" : `Default: ${given}`
}

/** The folder a start of `handle`'s SOP prefills: where their most recently updated session among `sessions` works,
 *  or "" when there's none. */
export function recentFolder(sessions: readonly Session[], handle: string): string {
  let newest: Session | undefined
  for (const x of sessions) if (x.person === handle && (!newest || x.updated_at > newest.updated_at)) newest = x
  return newest?.cwd ?? ""
}

/** The request that sends `text` to text inbox `name` of a thread with `inboxes`: the message inbox is the one a
 *  message naming none goes to. */
export function textPrompt(inboxes: Pick<ThreadInboxes, "message">, name: string, text: string): PromptRequest {
  return name === inboxes.message ? { text } : { text, inbox: name }
}
