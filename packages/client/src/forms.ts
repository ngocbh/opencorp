// Forms built from the JSON Schemas the office sends for an SOP's start and a thread's typed inbox: a field per
// property, and the value what a person typed in them makes. The TUI and HQ draw the fields their own way.
import type { ThreadInbox } from "@opencorp/protocol"

type Json = Record<string, unknown>

/** What a field takes: text as typed, a whole number, a number, true or false, one of its choices, or JSON for
 *  anything else (a record, a list, a union). */
export type FieldKind = "text" | "integer" | "number" | "boolean" | "choice" | "json"

/** One field of a form: the property `name` it fills, its `label` and `description`, what it takes, whether it must be
 *  filled (`required`: neither Optional nor defaulted), whether it takes null (`nullable`), its `default` (undefined
 *  for none), its `choices`, and for JSON a `hint` of the shape it takes. */
export interface FormField {
  readonly name: string
  readonly label: string
  readonly description: string | null
  readonly kind: FieldKind
  readonly required: boolean
  readonly nullable: boolean
  readonly default: unknown
  readonly choices: readonly string[]
  readonly hint: string | null
  /** The values the choices stand for, in their order. */
  readonly values: readonly unknown[]
}

/** The fields of `schema`, an object's JSON Schema with its refs into its own `$defs`, one per property in order; none
 *  for a schema with no properties. */
export function formFields(schema: Json): FormField[] {
  const defs = isObject(schema.$defs) ? schema.$defs : {}
  const properties = isObject(schema.properties) ? schema.properties : {}
  const required = Array.isArray(schema.required) ? schema.required : []
  return Object.entries(properties).map(([name, raw]) => {
    const property = resolved(isObject(raw) ? raw : {}, defs)
    const options = Array.isArray(property.anyOf) ? property.anyOf.map((o) => resolved(isObject(o) ? o : {}, defs)) : null
    const nonNull = options?.filter((o) => o.type !== "null") ?? null
    const nullable = options !== null && nonNull!.length < options.length
    const taken = nonNull !== null && nonNull.length === 1 ? { ...nonNull[0]!, ...titled(property) } : property
    const values = Array.isArray(taken.enum) ? taken.enum : "const" in taken ? [taken.const] : []
    const kind: FieldKind = nonNull !== null && nonNull.length !== 1 ? "json" : kindOf(taken, values)
    return {
      name,
      label: typeof taken.title === "string" ? taken.title : name,
      description: typeof taken.description === "string" ? taken.description : null,
      kind,
      required: required.includes(name),
      nullable,
      default: "default" in taken ? taken.default : undefined,
      choices: values.map((value) => String(value)),
      hint: kind === "json" ? shown(sample(taken, defs, 0)) : null,
      values,
    }
  })
}

/** The form of a value for typed inbox `inbox`: a record's items take a field per property and send the record they
 *  make; any other item takes one field, named by the inbox (labelled by the item's title, else that name), whose value
 *  is the item. `item` turns the form's value (`formValue`) into the one the inbox takes. */
export function inboxForm(inbox: Pick<ThreadInbox, "name" | "items">): {
  fields: FormField[]
  item: (value: Record<string, unknown>) => unknown
} {
  const items: Json = inbox.items ?? {}
  if (isObject(items.properties)) return { fields: formFields(items), item: (value) => value }
  // The item's schema as the one property of a record, its $defs at the root, where formFields reads them.
  const { $defs, ...schema } = items
  const record = { type: "object", properties: { [inbox.name]: schema }, required: [inbox.name], $defs }
  return { fields: formFields(record), item: (value) => value[inbox.name] }
}

/** The value of a form of `fields` that a person filled with `typed`, by field name, and what doesn't fit, by field
 *  name. A field left blank is left out, for the flow's default or null, unless it must be filled; text that must be
 *  filled is what was typed, empty too, so only a field never filled in is missing. Text goes as typed; a number, a
 *  boolean, a choice and JSON are read from it. */
export function formValue(
  fields: readonly FormField[],
  typed: Readonly<Record<string, string>>,
): { value: Record<string, unknown>; errors: Record<string, string> } {
  const value: Record<string, unknown> = {}
  const errors: Record<string, string> = {}
  for (const field of fields) {
    const given = Object.hasOwn(typed, field.name)
    const raw = given ? typed[field.name]! : ""
    if (raw.trim() === "" && !(given && field.required && field.kind === "text")) {
      if (field.required) errors[field.name] = "required"
      continue
    }
    const read = readField(field, raw)
    // Defined, not assigned, so a field named `__proto__` is a field.
    if ("error" in read) errors[field.name] = read.error
    else Object.defineProperty(value, field.name, { value: read.value, enumerable: true, writable: true, configurable: true })
  }
  return { value, errors }
}

/** `raw`, typed in `field`, as the value it stands for, or why it doesn't fit. */
function readField(field: FormField, raw: string): { value: unknown } | { error: string } {
  const text = raw.trim()
  switch (field.kind) {
    case "text":
      return { value: raw }
    case "integer": {
      const n = Number(text)
      return /^-?\d+$/u.test(text) && Number.isSafeInteger(n) ? { value: n } : { error: "must be a whole number" }
    }
    case "number": {
      const n = Number(text)
      return /^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/u.test(text) && Number.isFinite(n)
        ? { value: n }
        : { error: "must be a number" }
    }
    case "boolean":
      return text === "true" || text === "false" ? { value: text === "true" } : { error: "must be true or false" }
    case "choice": {
      const at = field.choices.indexOf(text)
      return at >= 0 ? { value: field.values[at] } : { error: `must be one of ${field.choices.join(", ")}` }
    }
    case "json": {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return { error: "must be JSON" }
      }
      if (field.hint?.startsWith("{") && !isObject(parsed)) return { error: "must be a JSON object" }
      if (field.hint?.startsWith("[") && !Array.isArray(parsed)) return { error: "must be a JSON list" }
      return { value: parsed }
    }
  }
}

/** What a field of `schema` takes, `values` being its choices. */
function kindOf(schema: Json, values: readonly unknown[]): FieldKind {
  if (values.length > 0) return "choice"
  switch (schema.type) {
    case "string":
      return "text"
    case "integer":
      return "integer"
    case "number":
      return "number"
    case "boolean":
      return "boolean"
    default:
      return "json"
  }
}

/** `schema` with its `$ref` into `defs`, if it is one, replaced by the entry it names, the ref's own keys kept. */
function resolved(schema: Json, defs: Json): Json {
  const ref = schema.$ref
  if (typeof ref !== "string" || !ref.startsWith("#/$defs/")) return schema
  const key = ref.slice("#/$defs/".length).replaceAll("~1", "/").replaceAll("~0", "~")
  const { $ref: _, ...rest } = schema
  return Object.hasOwn(defs, key) && isObject(defs[key]) ? { ...(defs[key] as Json), ...rest } : schema
}

/** `schema`'s title and description, to keep on the member of a union with null. */
function titled(schema: Json): Json {
  const kept: Json = {}
  for (const key of ["title", "description", "default"]) if (key in schema) kept[key] = schema[key]
  return kept
}

/** A value of `schema`'s shape, to show what a JSON field takes; past a few levels, a placeholder. */
function sample(schema: Json, defs: Json, depth: number): unknown {
  const at = resolved(schema, defs)
  if (depth > 3) return "…"
  if (Array.isArray(at.anyOf)) {
    const first = at.anyOf.map((o) => resolved(isObject(o) ? o : {}, defs)).find((o) => o.type !== "null")
    return first === undefined ? null : sample(first, defs, depth)
  }
  if (Array.isArray(at.enum) && at.enum.length > 0) return at.enum[0]
  switch (at.type) {
    case "object": {
      const properties = isObject(at.properties) ? at.properties : {}
      return Object.fromEntries(
        Object.entries(properties).map(([key, inner]) => [key, sample(isObject(inner) ? inner : {}, defs, depth + 1)]),
      )
    }
    case "array":
      return [sample(isObject(at.items) ? at.items : {}, defs, depth + 1)]
    case "integer":
    case "number":
      return 0
    case "boolean":
      return false
    case "null":
      return null
    default:
      return "…"
  }
}

/** `value` as JSON, one line, with a space after each colon and comma. */
function shown(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(shown).join(", ")}]`
  if (isObject(value)) return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${shown(v)}`).join(", ")}}`
  return JSON.stringify(value) ?? "null"
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
