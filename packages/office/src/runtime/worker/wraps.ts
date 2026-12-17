/** What a flow's own steps call: what the office's gate weighs before an agent's call of a granted flow runs, and the
 *  office before an SOP starts and before a chat's next reply, since those steps run ungated. */
import type { ComposedFlow } from "@ngocbh/yian"
import { staticNodes, staticPathOf } from "@ngocbh/yian/run"
import { type KnownWords, type StepCall, toolWords } from "../../company/rules.ts"

/** The office's tool groups a run may have, by name: each one's tools, or null where they aren't known (an SOP's or a
 *  chat's, before it starts). A group a step names that isn't one of them is an MCP server. */
export type RunGroups = Readonly<Record<string, readonly { readonly name: string }[] | null>>

type Steps = ReturnType<typeof staticNodes>

/** The names yian serves itself, which no rule names: a step's bare `take` or `sleep`, and `ask`, its question. */
const BUILT_INS: ReadonlySet<string> = new Set(["take", "sleep", "ask"])
/** A flow a step calls: yian's static graph doesn't name it. */
const A_FLOW: readonly KnownWords[] = [["flow", null], ["flow", null, null]]
/** A memory's tool a step calls: yian's `hostToolCall()` is null for one. */
const A_MEMORY_TOOL: readonly KnownWords[] = [["memory", null, null]]

/**
 * What the flow tool `tool`, which the agent at node `node` of `flow` granted, calls with its own steps, in a run with
 * `groups`: the words a rule names each by (`toolWords`), each once, in the order they are written. A step is a `call:`,
 * `map`, `loop` or a `call(...)` in a binding, in the flow tool and in the flows it calls in turn. An agent inside it is
 * left out, as its model's calls are gated on their own. Null when they can't be read: the flow tool's nodes aren't
 * found, or yian can't say what a step calls.
 *
 * Words the flow doesn't say are null (`KnownWords`), and a step that may call one of several has the words of each. So
 * a host tool named without its group (`call: merge`) is the tool of the group of `groups` that has it; where none is
 * known to, it may be any group's or MCP server's.
 *
 * It reads yian's static graph (`staticNodes`): a flow tool's nodes sit under `<agent>/<tool>/`, a flow a step calls
 * under the step, and a step that calls a tool names it (`hostToolCall()`) and its module (`toolModules()`). Those two
 * node methods aren't yian's documented API yet (yian#1823 asks for one); the tests of this file and the worker's gate
 * tests pin each way a flow reaches a tool as listed, so a yian change that returns nothing where it used to throw fails
 * a test rather than open the gate. A CODE step that imports a module and calls it in its own code isn't a step that
 * calls a tool, so it isn't seen.
 */
export function flowStepCalls(flow: ComposedFlow, node: string, tool: string, groups: RunGroups): KnownWords[] | null {
  try {
    const root = `${staticPathOf(node)}/${tool}/`
    const inside = staticNodes(flow).filter(([at]) => at.startsWith(root))
    return inside.length === 0 ? null : (stepCalls(inside, groups)?.map(({ words }) => words) ?? null)
  } catch {
    return null
  }
}

/** What the whole of `flow` calls with its own steps, as `flowStepCalls` reads a flow tool's: what its nodes and the
 *  flows they call in turn call, but not what a flow an agent of it grants calls, which the gate weighs when the agent
 *  calls it. Null when they can't be read. */
export function ownStepCalls(flow: ComposedFlow, groups: RunGroups): KnownWords[] | null {
  return ownCalls(flow, groups)?.map(({ words }) => words) ?? null
}

/** The tools the whole of `flow` calls with its own steps, each with the first step that calls it: what `ownStepCalls`
 *  reads, but for the flows its steps call, whose own steps are read too. Null when they can't be read. */
export function ownToolCalls(flow: ComposedFlow, groups: RunGroups): StepCall[] | null {
  return ownCalls(flow, groups)?.filter(({ words }) => words[0] !== "flow") ?? null
}

/** What the whole of `flow` calls with its own steps (`stepCalls`); null when they can't be read. */
function ownCalls(flow: ComposedFlow, groups: RunGroups): StepCall[] | null {
  try {
    return stepCalls(staticNodes(flow), groups)
  } catch {
    return null
  }
}

/** What the steps `nodes` (yian's static nodes, by path) call in a run with `groups`, each once, with the first step
 *  that does, leaving out the agents and what is under them; null when yian can't say what a step calls. Throws what
 *  yian's node methods throw. */
function stepCalls(nodes: Steps, groups: RunGroups): StepCall[] | null {
  const agents = nodes.filter(([, step]) => step.kind === "agent").map(([at]) => `${at}/`)
  const parent = (at: string) => at.slice(0, Math.max(0, at.lastIndexOf("/")))
  // A node with nodes under it calls the flow they are, but for a `map` or `loop` of a tool, whose body yian makes. One
  // of a memory's tool counts as calling a flow too: `hostToolCall()` is null there, so nothing used here tells its body
  // from a flow that calls the tool.
  const callers = new Set(nodes.map(([at]) => parent(at)))
  const made = new Set(nodes.filter(([, step]) => step.hostToolCall()?.bodyOf != null).map(([at]) => at))
  for (const at of made) callers.delete(parent(at))
  const found = new Map<string, StepCall>()
  for (const [at, step] of nodes) {
    if (step.kind === "agent" || agents.some((agent) => at.startsWith(agent))) continue
    const called = callers.has(at) ? A_FLOW : toolCalled(step, groups)
    for (const words of called) {
      if (words === null) return null
      const key = JSON.stringify(words)
      if (!found.has(key)) found.set(key, { step: made.has(at) ? parent(at) : at, words })
    }
  }
  return [...found.values()]
}

/** The words of the tool `step` calls in a run with `groups`: of each it may be, where the step doesn't say which, and
 *  none for a step that calls no tool, or yian's own. A null in their place is a tool whose name isn't known or no rule
 *  can write. */
function toolCalled(step: Steps[number][1], groups: RunGroups): readonly (KnownWords | null)[] {
  const call = step.hostToolCall()
  const [module] = step.toolModules()
  if (module !== undefined) {
    // A one-export alias names its export in its ref (`./tools.ts:quote`); a group's call names the tool.
    const colon = module.ref.indexOf(":")
    const name = colon >= 0 ? module.ref.slice(colon + 1).trim() : (call?.toolId ?? "")
    return [toolWords({ kind: "module", alias: module.alias, ref: module.ref, export: name })]
  }
  if (call === null) return step.kind === "tool" ? A_MEMORY_TOOL : []
  const { group, toolId: tool } = call
  if (group !== null) {
    return [toolWords(Object.hasOwn(groups, group) ? { kind: "host", group, tool } : { kind: "mcp", server: group, tool })]
  }
  if (BUILT_INS.has(tool)) return []
  const holding = Object.keys(groups).filter((name) => groups[name]?.some((spec) => spec.name === tool))
  if (holding.length > 0) return holding.map((name) => toolWords({ kind: "host", group: name, tool }))
  return [["host", null, tool], ["mcp", null, tool], toolWords({ kind: "host", group: null, tool })]
}
