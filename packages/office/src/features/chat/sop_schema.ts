/** An SOP's forms, from its flow: the JSON Schema of the inputs a start gives (Yian's `inputSchema`, less what the
 *  office binds), and of the values each typed inbox of its thread takes, as plain JSON for a client's form or a
 *  model's tool. */
import path from "node:path"
import { type ComposedFlow, inputSchema } from "@ngocbh/yian"
import { logJson } from "@ngocbh/yian/run"
import { type SopForm, sopName, type ThreadInboxes } from "@opencorp/protocol"
import { type FlowShape, flowShape } from "../../company/flow_shape.ts"
import { loadConfined } from "../../company/flows.ts"
import type { CompanyRepo } from "../../company/loader.ts"
import { personFlow } from "../../runtime/worker/job.ts"
import { errorName } from "../../runtime/worker/rpc.ts"
import { refs, withDefs } from "../../util/json_schema.ts"
import { sopInputs } from "./run_spec.ts"

type Json = Record<string, unknown>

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

/** The forms of the SOPs `handle` lists in `repo`, the commit checked out at `pin`, in their order: each one's name,
 *  its flow's description, and the schema of its start (`startSchema`). One whose flow doesn't load, or whose inputs
 *  have no JSON Schema, has no form: `log` says why, by the error's type. */
export async function sopForms(
  repo: CompanyRepo,
  pin: string,
  handle: string,
  log: (line: string) => void,
): Promise<SopForm[]> {
  const forms: SopForm[] = []
  for (const entry of repo.people.get(handle)?.sops ?? []) {
    const name = sopName(entry)
    let flow: ComposedFlow
    try {
      flow = await loadConfined(pin, path.join(pin, personFlow(handle, entry.flow)))
    } catch (error) {
      log(`the SOP ${name} of @${handle} has no form: its flow doesn't load (${errorName(error)})`)
      continue
    }
    try {
      forms.push({ name, description: flow.description ?? null, inputs: startSchema(flow) })
    } catch (error) {
      log(`the SOP ${name} of @${handle} has no form: its inputs have no JSON Schema (${errorName(error)})`)
    }
  }
  return forms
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
