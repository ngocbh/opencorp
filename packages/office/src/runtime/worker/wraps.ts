/** What a flow's own steps call: what the office's gate weighs before an agent's call of a granted flow runs, and the
 *  office before an SOP starts and before a chat's next reply, since those steps run ungated. */
import type { ComposedFlow } from "@ngocbh/yian"
import { stepTools, type StepToolSource } from "@ngocbh/yian/run"
import type { GatedCall } from "@ngocbh/yian/tools"
import { repoFile } from "../../company/flows.ts"
import { type FlowFiles, type KnownWords, type StepCall, toolWords } from "../../company/rules.ts"

/** The office's tool groups a run may have, by name: each one's tools, or null where they aren't known (an SOP's or a
 *  chat's, before it starts). A group a step names that isn't one of them is an MCP server. */
export type RunGroups = Readonly<Record<string, readonly { readonly name: string }[] | null>>

/** A flow a step calls, by any name: the step's file has its own name for it, so the one a rule says may not be it. */
const A_FLOW: readonly KnownWords[] = [["flow", null], ["flow", null, null]]
/** A memory's tool a step calls: a flow a step calls has its own names for the memories it is given. */
const A_MEMORY_TOOL: readonly KnownWords[] = [["memory", null, null]]

/** An agent's call of a flow it grants: the agent's node and the name its model calls the flow by. */
type Grant = Pick<GatedCall, "node" | "tool">

/**
 * What the flow tool `tool`, which the agent at node `node` of `flow` granted, calls with its own steps, in a run with
 * `groups`: the words a rule names each by (`toolWords`), each once, in the order they are written. A step is a `call:`,
 * `map`, `loop` or a `call(...)` in a binding, in the flow tool and in the flows it calls in turn (yian's `stepTools`).
 * An agent inside it is left out, as its model's calls are gated on their own. Null when they can't be read: the flow
 * tool isn't found, or no rule can name what a step calls.
 *
 * Words the flow doesn't say are null (`KnownWords`), and a step that may call one of several has the words of each. So
 * a host tool named without its group (`call: merge`) is the tool of the group of `groups` that has it; where none is
 * known to, it may be any group's or MCP server's. A flow a step calls has no known name here: rules name it by its file
 * (`flowFiles`). A CODE step that imports a module and calls it in its own code isn't a step that calls a tool, so it
 * isn't seen.
 */
export function flowStepCalls(flow: ComposedFlow, node: string, tool: string, groups: RunGroups): KnownWords[] | null {
  return stepCalls(flow, groups, { node, tool })?.map(({ words }) => words) ?? null
}

/** What the whole of `flow` calls with its own steps, as `flowStepCalls` reads a flow tool's: what its nodes and the
 *  flows they call in turn call, but not what a flow an agent of it grants calls, which the gate weighs when the agent
 *  calls it. Null when they can't be read. */
export function ownStepCalls(flow: ComposedFlow, groups: RunGroups): KnownWords[] | null {
  return stepCalls(flow, groups)?.map(({ words }) => words) ?? null
}

/** The tools the whole of `flow` calls with its own steps, each with the first step that calls it: what `ownStepCalls`
 *  reads, but for the flows its steps call, whose own steps are read too. Null when they can't be read. */
export function ownToolCalls(flow: ComposedFlow, groups: RunGroups): StepCall[] | null {
  return stepCalls(flow, groups)?.filter(({ words }) => words[0] !== "flow") ?? null
}

/** The flow files that a call runs (`FlowFiles`) of a flow written in the files `written`, by path, whose steps are those
 *  of `flow`, loaded from the pin `pin`, or, with `grant`, of the flow that call runs. Null when they can't be read. */
export function flowFiles(
  flow: ComposedFlow,
  pin: string,
  written: readonly (string | null)[],
  grant: Grant | null = null,
): FlowFiles | null {
  const inRepo = (file: string | null) => (file === null ? null : repoFile(pin, file))
  try {
    const steps = stepTools(flow, { grant }).flatMap(({ source }) =>
      source.kind === "flow" ? [source.path, ...source.fillings] : [])
    return { own: written.map(inRepo), steps: [...new Set(steps)].map(inRepo) }
  } catch {
    return null
  }
}

/** What the steps of `flow`, or of the flow `grant` runs, call in a run with `groups`, each once, with the first step
 *  that does; null when they can't be read. */
function stepCalls(flow: ComposedFlow, groups: RunGroups, grant: Grant | null = null): StepCall[] | null {
  try {
    const found = new Map<string, StepCall>()
    for (const { node, source } of stepTools(flow, { grant })) {
      for (const words of wordsOf(source, groups)) {
        if (words === null) return null
        const key = JSON.stringify(words)
        if (!found.has(key)) found.set(key, { step: node, words })
      }
    }
    return [...found.values()]
  } catch {
    return null
  }
}

/** The words of what a step calls, `source`, in a run with `groups`: of each it may be, where the step doesn't say which,
 *  and none for yian's own. A null in their place is a tool whose name no rule can write. */
function wordsOf(source: StepToolSource, groups: RunGroups): readonly (KnownWords | null)[] {
  if (source.kind === "builtin") return []
  if (source.kind === "flow") return A_FLOW
  if (source.kind === "memory") return A_MEMORY_TOOL
  if (source.kind !== "run") return [toolWords(source)]
  const { group, tool } = source
  if (group !== null) {
    return [toolWords(Object.hasOwn(groups, group) ? { kind: "host", group, tool } : { kind: "mcp", server: group, tool })]
  }
  const holding = Object.keys(groups).filter((name) => groups[name]?.some((spec) => spec.name === tool))
  if (holding.length > 0) return holding.map((name) => toolWords({ kind: "host", group: name, tool }))
  return [["host", null, tool], ["mcp", null, tool], toolWords({ kind: "host", group: null, tool })]
}
