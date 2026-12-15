/** An SOP's inputs, from its flow: the forms of a start (the JSON Schema of the inputs it gives, Yian's `inputSchema`
 *  less what the office binds) and of each typed inbox of its thread, as plain JSON for a client's form or a model's
 *  tool; the messages in the employee's start's inputs, signed as the employee's (Yian's `signInputs`), a person's
 *  left as theirs; the check of a start's inputs, Yian's `checkInputs`, before anything is stored; and the check of a
 *  value sent to a typed inbox, for a message no one may give and a file outside the thread's folder. */
import path from "node:path"
import { fileURLToPath } from "node:url"
import { checkInputs, type ComposedFlow, inputSchema, signInputs, SigningRefused } from "@ngocbh/yian"
import { FileRef, logJson } from "@ngocbh/yian/run"
import { type SopForm, sopName, type ThreadInboxes } from "@opencorp/protocol"
import { type FlowShape, flowShape } from "../../company/flow_shape.ts"
import { loadConfined, outsideRoot, readFault, resolvePath } from "../../company/flows.ts"
import type { CompanyRepo } from "../../company/loader.ts"
import { HarnessError } from "../../runtime/sessions/state.ts"
import { personFlow } from "../../runtime/worker/job.ts"
import { errorName } from "../../runtime/worker/rpc.ts"
import { refs, withDefs } from "../../util/json_schema.ts"
import { peopleLabels, perTurnModel, sopInputs } from "./run_spec.ts"

type Json = Record<string, unknown>

/** Code points of Yian's words a refused start or value quotes, all its errors together. */
const WHY_CHARS = 2000

/** `why`, Yian's words, cut at `WHY_CHARS` code points, as a refusal quotes them. */
function cut(why: string): string {
  const chars = [...why]
  return chars.length > WHY_CHARS ? `${chars.slice(0, WHY_CHARS).join("")}…` : why
}

/** The JSON Schema of the inputs a start of `flow`, of shape `shape`, gives (`sopInputs`): Yian's `inputSchema` with
 *  those properties alone, in order, those of them it requires, and the `$defs` they reach. Plain JSON: an int is a
 *  number. Throws `RangeError` when an input's type has no JSON Schema. */
export function startSchema(flow: ComposedFlow, shape: FlowShape = flowShape(flow)): Json {
  const schema = plain(inputSchema(flow))
  const shown = schema.properties as Json
  const takes = sopInputs(shape).filter((name) => Object.hasOwn(shown, name))
  const properties = Object.fromEntries(takes.map((name) => [name, shown[name]]))
  const required = ((schema.required ?? []) as string[]).filter((name) => takes.includes(name))
  const defs = schema.$defs as Json | undefined
  return withDefs({ additionalProperties: false, properties, required, type: "object" }, defs)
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

/** No `YIAN_*` values: the environment the office runs flows under. */
const env = () => undefined

/**
 * `inputs`, given for `loaded`'s inputs, its inboxes among them, with each user message in them signed by `author`
 * (Yian's `signInputs`, which signs none in an inbox's value), with no one to tell the author apart from; or Yian's
 * refusal, whatever the input's type and at any depth: `unsigned_message` for a value nested too deep to read, before
 * any is read; then `signed_message` for a message that carries an author or an action part, which only signing sets;
 * then `forged_message` for one that only a run makes, an assistant, tool or system turn or a tool call or result,
 * which the flow's agents would read as their own turns; then `unsigned_message` for a user message an input's type
 * takes but can't sign.
 */
function signed(
  loaded: ComposedFlow,
  inputs: Readonly<Record<string, unknown>>,
  author: string,
): Record<string, unknown> | SigningRefused {
  try {
    return signInputs(loaded, inputs, { author, people: [], env })
  } catch (error) {
    if (error instanceof SigningRefused) return error
    throw error
  }
}

/**
 * `inputs`, given for a start of SOP `sop`, whose flow is `loaded`, of a thread of employee `handle` at `repo`, the
 * thread's commit, as its run is to take them.
 *
 * The employee's start (`employee`) gives what its model wrote: each user message in them is signed as the employee
 * (Yian's `signInputs`), by their handle, the author of the employee's messages to a thread, so the flow's agents read
 * it as the employee's own words, never a person's. A person's start, which only a signed-in person makes, gives its
 * inputs as typed: a user message in them stays unsigned, and Yian gives it to the flow's agents as their own user's,
 * the thread's person, who made the start.
 *
 * Refused 422 `invalid_inputs`, in Yian's words, for either start: a message no one may give (`signed`), one already
 * signed or one that only a run makes. The employee's is refused too for a user message its type takes but can't sign,
 * a value nested deeper than Yian signs, and a message to sign when the employee's handle reads as another person's
 * handle or name, as the run's agents know them (`peopleLabels`). A person's nested so deep passes here unread,
 * and `checkStartInputs`, at the same limit, refuses it: call that on what this returns, never on the inputs given,
 * since the defaults it fills in are the flow's own words. The thread stores the result, and each of its runs starts on
 * it: the messages are signed once, at the start.
 */
export function startInputs(
  sop: string,
  loaded: ComposedFlow,
  inputs: Readonly<Record<string, unknown>>,
  { employee, handle, repo }: { employee: boolean; handle: string; repo: CompanyRepo },
): Record<string, unknown> {
  const given = signed(loaded, inputs, handle)
  if (given instanceof SigningRefused) {
    // A person's start signs nothing, and `checkStartInputs` refuses the depth.
    if (!employee && (given.code === "unsigned_message" || given.code === "too_deep")) return { ...inputs }
    throw new HarnessError(422, "invalid_inputs", `the SOP ${sop}'s inputs don't fit: ${cut(given.message)}`)
  }
  // Yian gives back an input it signed nothing in as itself.
  if (!employee || Object.keys(inputs).every((name) => given[name] === inputs[name])) return { ...inputs }
  const people = peopleLabels([...repo.people.values()].filter((person) => person.handle !== handle))
  try {
    return signInputs(loaded, inputs, { author: handle, people, env })
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    const why = `the SOP ${sop}'s messages can't be signed as @${handle}: ${cut(error.message)}`
    throw new HarnessError(422, "invalid_inputs", why)
  }
}

/**
 * Checks `inputs`, a start's of SOP `sop`, whose flow `loaded` has shape `shape`, as its run will check them (Yian's
 * `checkInputs`), and returns the inputs to store. Checked beside `bound`, the inputs the office binds (`sopBound`),
 * with the model of an SOP that takes one per turn as null, as a thread starts on its connection's own, and its
 * memories bound later, under no `YIAN_*` values, as the office runs flows. Refused 422 `invalid_inputs` naming each
 * input that doesn't fit and each assert that fails, in Yian's words, and naming an input that holds a file at any
 * depth, given or its default, outside `folder`, the real path of the folder the thread works in (`placeFiles`): any
 * mapping in a file's JSON form is a file, whatever the input's type, so a typed record with exactly a file's keys and
 * a web address as its `uri` is refused too.
 *
 * The inputs to store are those given, but that an input holding a file, given or by its default, is stored as Yian
 * reads it with each file's uri its real path: the run then reads the file that was checked, never one its worker
 * would find from its own folder. An input a start doesn't give (`sopInputs`) is the caller's to refuse first.
 */
export async function checkStartInputs(
  sop: string,
  loaded: ComposedFlow,
  shape: FlowShape,
  inputs: Readonly<Record<string, unknown>>,
  bound: Readonly<Record<string, unknown>>,
  folder: string,
): Promise<Record<string, unknown>> {
  const fixed = { ...bound, ...(perTurnModel(shape) ? { model: null } : {}) }
  const check = await checkInputs(loaded, { ...inputs, ...fixed }, { env, memoriesBoundLater: true })
  if (!check.ok) {
    const why = check.errors.map((error) => error.message).join("; ")
    throw new HarnessError(422, "invalid_inputs", `the SOP ${sop}'s inputs don't fit: ${cut(why)}`)
  }
  const stored: Record<string, unknown> = { ...inputs }
  for (const [name, value] of Object.entries(check.inputs)) {
    if (Object.hasOwn(fixed, name)) continue
    const placed = placeFiles(value, folder)
    if (placed === null) {
      throw new HarnessError(
        422,
        "invalid_inputs",
        `the SOP ${sop}'s input '${name}' names a file outside the folder the thread works in; give a file there`,
      )
    }
    if (placed.files > 0) put(stored, name, placed.value)
  }
  return stored
}

/**
 * `value`, sent by the thread's person to typed inbox `inbox` of a thread of employee `handle`, whose SOP's flow is
 * `loaded`, as the thread's run is to take it: as given, but that a value holding a file is as Yian would read it, with
 * each file's uri its real path, so the run reads the file that was checked. A user message in it stays unsigned, the
 * person's own words, as in their start (`startInputs`).
 *
 * Refused 422 `refused` for a message no one may give, one already signed or one that only a run makes, and for a value
 * nested too deep to look for one, in Yian's words (`signed`); and for a file at any depth outside `folder`, the real
 * path of the folder the thread works in, any mapping in a file's JSON form being one (`placeFiles`). The check of the
 * inbox's item type is left to the run, whose send makes it.
 */
export function sentValue(
  loaded: ComposedFlow,
  inbox: string,
  value: unknown,
  { handle, folder }: { handle: string; folder: string },
): unknown {
  const given = signed(loaded, { [inbox]: value }, handle)
  if (given instanceof SigningRefused) {
    throw new HarnessError(422, "refused", `inbox ${inbox} can't take it: ${cut(given.message)}`)
  }
  const placed = placeFiles(value, folder)
  if (placed === null) {
    const why = `inbox ${inbox} takes no file outside the folder the thread works in; give a file there`
    throw new HarnessError(422, "refused", why)
  }
  return placed.files > 0 ? placed.value : value
}

/**
 * `value`, an input as Yian reads it or a value sent to an inbox, as JSON, each file in it, at any depth, with its uri
 * the real path inside `folder` it names (`insideFolder`), and how many files it holds; null when one is outside. A file
 * is a `FileRef`, as Yian reads one at a `file` slot, or any mapping in a file's JSON form (`fileForm`), whatever type
 * declares it: a flow may pass a typed record on to a child flow's `Any`, and read it there as a file. An int Yian made
 * a `bigint` is a number, or its digits as text past what a number holds exactly, which JSON can't.
 */
function placeFiles(value: unknown, folder: string): { value: unknown; files: number } | null {
  let files = 0
  let outside = false
  const place = (at: unknown): unknown => {
    const file = FileRef.isFileRef(at) ? at : fileForm(at)
    if (file !== null) {
      files += 1
      const real = insideFolder(file.uri, folder)
      if (real === null) outside = true
      return { uri: real ?? file.uri, mime: file.mime, name: file.name }
    }
    if (typeof at === "bigint") return Number.isSafeInteger(Number(at)) ? Number(at) : at.toString()
    if (Array.isArray(at)) return at.map(place)
    if (typeof at === "object" && at !== null) {
      const out: Record<string, unknown> = {}
      for (const [key, inner] of Object.entries(at)) put(out, key, place(inner))
      return out
    }
    return at
  }
  const placed = place(value)
  return outside ? null : { value: placed, files }
}

/** Sets `record[key]` to `value`, defined rather than assigned, so a key named `__proto__` is a key. */
function put(record: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true })
}

/** A file's JSON form. */
interface FileForm {
  readonly uri: string
  readonly mime: string | null
  readonly name: string | null
}

/** `value` when it is in a file's JSON form, as Yian reads one: a mapping with exactly the keys `uri` (text), `mime` and
 *  `name` (each text or null); else null. */
function fileForm(value: unknown): FileForm | null {
  if (typeof value !== "object" || value === null || Object.keys(value).length !== 3) return null
  const { uri, mime, name } = value as Json
  const textOrNull = (field: unknown) => field === null || typeof field === "string"
  return typeof uri === "string" && textOrNull(mime) && textOrNull(name) ? (value as FileForm) : null
}

/** The real path of the file `uri` names inside `folder` (a real path): `uri` is a path, relative to the folder or
 *  absolute, or a `file:` URL, whose real path (made from its deepest existing folder's, for a file not there yet)
 *  must be inside it. Null for one outside it, any other URL, and a path that can't be read. */
export function insideFolder(uri: string, folder: string): string | null {
  if (uri.includes("\0")) return null
  let at: string
  if (/^file:/iu.test(uri)) {
    try {
      at = fileURLToPath(uri)
    } catch {
      return null
    }
  } else if (/^[a-z][a-z0-9+.-]*:/iu.test(uri)) {
    return null
  } else {
    at = path.resolve(folder, uri)
  }
  const real = resolvePath(at)
  return outsideRoot(folder, real) ? null : real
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
