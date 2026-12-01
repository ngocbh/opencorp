/** The tool modules' tools a flow's own steps call: what the office's gate weighs before an agent's call of a granted
 *  flow runs, and the office before an SOP starts, since those steps run ungated. */
import type { ComposedFlow } from "@ngocbh/yian"
import { staticNodes, staticPathOf } from "@ngocbh/yian/run"
import type { ModuleTool } from "./rpc.ts"

/**
 * The module tools the flow tool `tool`, which the agent at node `node` of `flow` granted, calls with its own steps: a
 * `call:`, `map` or `loop` of one, in it and in the flows it calls in turn, each once, in the order they are written.
 * An agent inside it is left out, as its model's calls are gated on their own. Null when they can't be read: the flow
 * tool's nodes aren't found, or yian can't say which tool a step calls.
 *
 * It reads yian's static graph (`staticNodes`): a flow tool's nodes sit under `<agent>/<tool>/`, and a step that calls
 * a module's tool names the module (`toolModules()`) and the tool (`hostToolCall()`). Those two node methods aren't
 * yian's documented API yet (yian#1823 asks for one); the worker's gate tests pin each way a flow reaches a module
 * tool as listed, so a yian change that returns nothing where it used to throw fails a test rather than open the gate.
 * A CODE step that imports a module and calls it in its own code isn't a step that calls a tool, so it isn't seen.
 */
export function flowModuleTools(flow: ComposedFlow, node: string, tool: string): ModuleTool[] | null {
  try {
    const root = `${staticPathOf(node)}/${tool}/`
    const inside = staticNodes(flow).filter(([at]) => at.startsWith(root))
    return inside.length === 0 ? null : stepsModuleTools(inside)
  } catch {
    return null
  }
}

/** The module tools the whole of `flow` calls with its own steps, as `flowModuleTools` reads a flow tool's: those its
 *  nodes and the flows they call in turn call, but not those of a flow an agent of it grants, which the gate weighs
 *  when the agent calls it. Null when they can't be read. */
export function ownModuleTools(flow: ComposedFlow): ModuleTool[] | null {
  try {
    return stepsModuleTools(staticNodes(flow))
  } catch {
    return null
  }
}

/** The module tools the steps `nodes` (yian's static nodes, by path) call, each once, leaving out the agents and what
 *  is under them; null when yian can't say which tool a step calls. Throws what yian's node methods throw. */
function stepsModuleTools(nodes: ReturnType<typeof staticNodes>): ModuleTool[] | null {
  const agents = nodes.filter(([, step]) => step.kind === "agent").map(([at]) => `${at}/`)
  const found = new Map<string, ModuleTool>()
  for (const [at, step] of nodes) {
    if (step.kind === "agent" || agents.some((agent) => at.startsWith(agent))) continue
    for (const module of step.toolModules()) {
      // A one-export alias names its export in its ref (`./tools.ts:quote`); a group's call names the tool.
      const colon = module.ref.indexOf(":")
      const name = colon >= 0 ? module.ref.slice(colon + 1).trim() : step.hostToolCall()?.toolId
      if (name === undefined || name === "") return null
      found.set(`${module.alias}\0${name}`, { alias: module.alias, export: name })
    }
  }
  return [...found.values()]
}
