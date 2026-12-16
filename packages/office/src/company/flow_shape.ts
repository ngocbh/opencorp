/** What the office reads of a flow it runs as a session's, from the flow loaded at the session's pinned commit: its
 *  inputs, its inboxes and their item types, its message inbox, and the inboxes its agents steer from. */
import path from "node:path"
import type { ComposedFlow } from "@ngocbh/yian"
import { loadConfined } from "./flows.ts"

/** An inbox input's items: whether they are messages (`Inbox(Message)`), which take text, and their type as Yian
 *  resolved it, which Yian's `send` checks a value against. */
export interface InboxShape {
  readonly message: boolean
  readonly item: unknown
}

/**
 * A flow's shape. `inputs` are the names it declares, in order; `memories` those that are memories. `inboxes` are its
 * inbox inputs, by name. `message` is its message inbox: the input `messages` when it is an `Inbox(Message)`, else
 * null. `steer` are the inboxes its agents read as steer inboxes (`steer_inbox:`), each once, in node order, a
 * child's own inbox input counted as the input it is passed. `choice` is the `/model` choice its `model` input takes
 * (`ModelChoice`), null when it has none; `namesProvider` whether a connection's choice takes the connection's provider
 * too, so yian stops the run, sending nothing, once that name is another provider's. An older company's takes none.
 */
export interface FlowShape {
  readonly inputs: readonly string[]
  readonly memories: readonly string[]
  readonly inboxes: ReadonlyMap<string, InboxShape>
  readonly message: string | null
  readonly steer: readonly string[]
  readonly choice: ModelChoice | null
  readonly namesProvider: boolean
}

/** The `/model` choice a flow's `model` input takes, by the fields of its record: `connection`, a connection and its
 *  model, as the template's chats take it; `provider`, a provider and model of the run's own connection, as an SOP
 *  written for that takes it. */
export type ModelChoice = "connection" | "provider"

/** The input a flow takes its `/model` choice in. */
const MODEL_INPUT = "model"

/** The input a flow's message inbox is, when it is an inbox of messages. */
const MESSAGE_INBOX = "messages"

/** yian's reserved wiring key an agent's `steer_inbox:` rides (`STEER_INBOX_KEY`), which yian doesn't export. Only
 *  `steer_inbox:` sets it: yian refuses a flow's own input or variable named with a leading `__`. */
const STEER_INBOX_KEY = "__steer_inbox"

/** A resolved type as the shape reads it; yian exports none of its classes. */
interface Type {
  kind?: string
  element?: Type
  required?: ReadonlySet<string>
  fields?: ReadonlyMap<string, Type>
}

/** A compiled node as the shape reads it: its kind, whether it reads a steer inbox, a start node's params, and its
 *  static child flows (a call's, loop's or map's, and an agent's flow tools). */
interface Node {
  kind?: string
  steerInbox?: boolean
  params?: readonly { name: string; contract?: { type?: Type } | null }[]
  originChildren?(): readonly unknown[]
}

/** A compiled flow as the shape walks it. */
interface Compiled {
  startId: string
  nodes: ReadonlyMap<string, Node>
  wiring: ReadonlyMap<string, ReadonlyMap<string, { source: unknown }>>
}

/** The shape of the flow at `flow`, relative to `pin`, loaded confined to it (`loadConfined`). Throws what the load
 *  throws: the flow doesn't load, or isn't a file inside `pin`. */
export async function readShape(pin: string, flow: string): Promise<FlowShape> {
  return flowShape(await loadConfined(pin, path.join(pin, flow)))
}

/** The shape of the loaded `flow`. */
export function flowShape(flow: ComposedFlow): FlowShape {
  const inputs: string[] = []
  const memories: string[] = []
  const inboxes = new Map<string, InboxShape>()
  let choice: ModelChoice | null = null
  let namesProvider = false
  for (const parameter of flow.input) {
    inputs.push(parameter.name)
    const type = parameter.contract?.type as Type | undefined
    if (type?.kind === "memory") memories.push(parameter.name)
    if (type?.kind === "inbox") inboxes.set(parameter.name, { message: isMessage(type.element), item: type.element })
    if (parameter.name === MODEL_INPUT) {
      choice = choiceOf(type)
      namesProvider = choice === "connection" && type!.fields!.has("provider")
    }
  }
  const message = inboxes.get(MESSAGE_INBOX)?.message === true ? MESSAGE_INBOX : null
  const top = new Map([...inboxes.keys()].map((name) => [name, name]))
  const steer = steerInboxes(flow.compiled as unknown as Compiled, top)
  return { inputs, memories, inboxes, message, steer, choice, namesProvider }
}

/** The `/model` choice a `model` input of `type` takes: a record with `connection` and `model` fields takes a
 *  connection's, one with `provider` and `model` fields a provider's; anything else none. */
function choiceOf(type: Type | undefined): ModelChoice | null {
  const fields = type?.kind === "object" ? type.fields : undefined
  if (fields?.has("connection") === true && fields.has("model")) return "connection"
  if (fields?.has("provider") === true && fields.has("model")) return "provider"
  return null
}

/** Whether `item` is a message: a record with a role and parts, as yian's `Message` is. */
function isMessage(item: Type | undefined): boolean {
  return item?.kind === "object" && item.required?.has("role") === true && item.required.has("parts")
}

/**
 * The flow's inboxes each agent of `graph` reads as its steer inbox, each once, in node order. `aliases` names, by
 * each inbox input of `graph`, the flow's inbox it is: a child's inbox input wired from a plain `${input.<name>}` of
 * its parent's is the parent's inbox. A steer inbox read from anything else names no inbox of the flow.
 */
function steerInboxes(graph: Compiled, aliases: ReadonlyMap<string, string>): string[] {
  const found: string[] = []
  const walk = (at: Compiled, names: ReadonlyMap<string, string>) => {
    for (const [id, node] of at.nodes) {
      const wiring = at.wiring.get(id)
      if (node.kind === "agent" && node.steerInbox === true) {
        const inbox = aliasOf(wiring?.get(STEER_INBOX_KEY)?.source, names)
        if (inbox !== null && !found.includes(inbox)) found.push(inbox)
      }
      for (const child of (node.originChildren?.() ?? []) as Compiled[]) {
        const params = child.nodes.get(child.startId)?.params ?? []
        const passed = new Map<string, string>()
        for (const param of params) {
          if (param.contract?.type?.kind !== "inbox") continue
          const inbox = aliasOf(wiring?.get(param.name)?.source, names)
          if (inbox !== null) passed.set(param.name, inbox)
        }
        if (passed.size > 0) walk(child, passed)
      }
    }
  }
  walk(graph, aliases)
  return found
}

/** The flow's inbox a wiring `source` reads: a `${input.<name>}` (yian accepts spaces inside the braces) of an inbox
 *  input in `names`; else null. */
function aliasOf(source: unknown, names: ReadonlyMap<string, string>): string | null {
  if (typeof source !== "string") return null
  const read = /^\$\{input\.([^.{}]+)\}$/u.exec(source.replace(/\s/gu, ""))
  return read === null ? null : (names.get(read[1]!) ?? null)
}
