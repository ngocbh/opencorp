/** An SOP's inputs, from its flow: the forms of a start (the JSON Schema of the inputs it gives, Yian's `inputSchema`
 *  less what the office binds) and of each typed inbox of its thread, as plain JSON for a client's form or a model's
 *  tool; and the check of a start's inputs, Yian's `checkInputs`, before anything is stored. */
import path from "node:path"
import { fileURLToPath } from "node:url"
import { checkInputs, type ComposedFlow, inputSchema } from "@ngocbh/yian"
import { FileRef, logJson } from "@ngocbh/yian/run"
import { type SopForm, sopName, type ThreadInboxes } from "@opencorp/protocol"
import { type FlowShape, flowShape } from "../../company/flow_shape.ts"
import { loadConfined, outsideRoot, readFault, resolvePath } from "../../company/flows.ts"
import type { CompanyRepo } from "../../company/loader.ts"
import { HarnessError } from "../../runtime/sessions/state.ts"
import { personFlow } from "../../runtime/worker/job.ts"
import { errorName } from "../../runtime/worker/rpc.ts"
import { refs, withDefs } from "../../util/json_schema.ts"
import { perTurnModel, sopInputs } from "./run_spec.ts"

type Json = Record<string, unknown>

/** Code points of Yian's words a refused start quotes, all its errors together. */
const WHY_CHARS = 2000

/** The JSON Schema of the inputs a start of `flow`, of shape `shape`, gives (`sopInputs`): Yian's `inputSchema` with
 *  those properties alone, in order, those of them it requires, and the `$defs` they reach. Plain JSON: an int is a
 *  number. Throws `RangeError` when an input's type has no JSON Schema. */
export function startSchema(flow: ComposedFlow, shape: FlowShape = flowShape(flow)): Json {
  const schema = plain(inputSchema(flow))
  const shown = schema.properties as Json
  const takes = sopInputs(shape).filter((name) => Object.hasOwn(shown, name))
  const properties = Object.fromEntries(takes.map((name) => [name, shown[name]]))
  const required = ((schema.required ?? []) as string[]).filter((name) => takes.includes(name))
  return withDefs({ additionalProperties: false, properties, required, type: "object" }, schema.$defs as Json | undefined)
}

/** The inboxes of a thread of `flow`, of shape `shape`, in order: an inbox of messages takes text; a typed one takes
 *  values, whose JSON Schema is its item type's, with the `$defs` it reaches. `message` is the thread's message inbox,
 *  where text with no inbox named goes. Throws `RangeError` when an item type has no JSON Schema. */
export function inboxSchemas(flow: ComposedFlow, shape: FlowShape = flowShape(flow)): ThreadInboxes {
  if (shape.inboxes.size === 0) return { message: null, inboxes: [] }
  const schema = plain(inputSchema(flow))
  const shown = schema.properties as Record<string, Json>
  const defs = schema.$defs as Json | undefined
  const inboxes: ThreadInboxes["inboxes"] = [...shape.inboxes].map(([name, inbox]) =>
    inbox.message
      ? { name, takes: "text" as const, items: null }
      : { name, takes: "value" as const, items: inlined(withDefs(shown[name]!.items as Json, defs)) },
  )
  return { message: shape.message, inboxes }
}

/**
 * The forms of the SOPs `handle` lists in `repo`, the commit checked out at `pin`, in their order: each one's name,
 * its flow's description, and the schema of its start (`startSchema`). One whose flow doesn't load, or whose inputs
 * have no JSON Schema, has no form: `log` says why, by the error's type. A fault that may pass (`readFault`), such as
 * too many open files, is thrown, never taken for a flow that doesn't load: the forms at one commit are always the
 * same, since `sop_start`'s schema is built from them, and Yian refuses a resumed run whose tools changed. `load`
 * loads a flow confined to `pin` (`loadConfined`).
 */
export async function sopForms(
  repo: CompanyRepo,
  pin: string,
  handle: string,
  log: (line: string) => void,
  { load = loadConfined }: { load?: (root: string, file: string) => Promise<ComposedFlow> } = {},
): Promise<SopForm[]> {
  const forms: SopForm[] = []
  for (const entry of repo.people.get(handle)?.sops ?? []) {
    const name = sopName(entry)
    let flow: ComposedFlow
    try {
      flow = await load(pin, path.join(pin, personFlow(handle, entry.flow)))
    } catch (error) {
      if (readFault(error)) throw error
      log(`the SOP ${name} of @${handle} has no form: its flow doesn't load (${errorName(error)})`)
      continue
    }
    try {
      forms.push({ name, description: flow.description ?? null, inputs: startSchema(flow) })
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      log(`the SOP ${name} of @${handle} has no form: its inputs have no JSON Schema (${errorName(error)})`)
    }
  }
  return forms
}

/**
 * Checks `inputs`, a start's of SOP `sop`, whose flow `loaded` has shape `shape`, as its run will check them (Yian's
 * `checkInputs`): beside `bound`, the inputs the office binds (`sopBound`), with the model of an SOP that takes one per
 * turn as null, as a thread starts on its connection's own, and its memories bound later, under no `YIAN_*` values, as
 * the office runs flows. Refused 422 `invalid_inputs` naming each input that doesn't fit and each assert that fails, in
 * Yian's words, and naming an input that holds a file, at any depth (a default's too), outside `folder`, the real path
 * of the folder the thread works in (`insideFolder`). An input a start doesn't give (`sopInputs`) is the caller's to
 * refuse first.
 */
export async function checkStartInputs(
  sop: string,
  loaded: ComposedFlow,
  shape: FlowShape,
  inputs: Readonly<Record<string, unknown>>,
  bound: Readonly<Record<string, unknown>>,
  folder: string,
): Promise<void> {
  const given = { ...inputs, ...bound, ...(perTurnModel(shape) ? { model: null } : {}) }
  const check = await checkInputs(loaded, given, { env: () => undefined, memoriesBoundLater: true })
  if (!check.ok) {
    const why = [...check.errors.map((error) => error.message).join("; ")]
    const told = why.length > WHY_CHARS ? `${why.slice(0, WHY_CHARS).join("")}…` : why.join("")
    throw new HarnessError(422, "invalid_inputs", `the SOP ${sop}'s inputs don't fit: ${told}`)
  }
  for (const [name, value] of Object.entries(check.inputs)) {
    if (files(value).every((file) => insideFolder(file.uri, folder))) continue
    throw new HarnessError(
      422,
      "invalid_inputs",
      `the SOP ${sop}'s input '${name}' names a file outside the folder the thread works in; give a file there`,
    )
  }
}

/** The files in `value`, an input as Yian reads it, at any depth: a `file` slot's value is a `FileRef`. */
function files(value: unknown): FileRef[] {
  if (FileRef.isFileRef(value)) return [value]
  if (Array.isArray(value)) return value.flatMap(files)
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(files)
  return []
}

/** Whether `uri`, a file's, names a file inside `folder` (a real path): a path, relative to the folder or absolute, or
 *  a `file:` URL, whose real path (its deepest existing folder's, for a file not there yet) is inside it. Any other
 *  URL, and a path that can't be read, isn't. */
export function insideFolder(uri: string, folder: string): boolean {
  if (uri.includes("\0")) return false
  let at: string
  if (/^file:/iu.test(uri)) {
    try {
      at = fileURLToPath(uri)
    } catch {
      return false
    }
  } else if (/^[a-z][a-z0-9+.-]*:/iu.test(uri)) {
    return false
  } else {
    at = path.resolve(folder, uri)
  }
  return !outsideRoot(folder, resolvePath(at))
}

/** `value`, a schema Yian made, as plain JSON: its ints, which Yian makes `bigint`s, as numbers. */
function plain(value: unknown): Json {
  return JSON.parse(logJson(value)) as Json
}

/** `schema` with its top-level `$ref` into its `$defs` replaced by the entry it names, so a form reads the item type at
 *  its root; the other entries stay, for the refs inside it. */
function inlined(schema: Json): Json {
  const { $defs, $ref, ...rest } = schema as { $defs?: Json; $ref?: unknown } & Json
  if (typeof $ref !== "string" || $defs === undefined || Object.keys(rest).length > 0) return schema
  const [key] = refs({ $ref })
  if (key === undefined || !Object.hasOwn($defs, key)) return schema
  return withDefs($defs[key] as Json, $defs)
}
