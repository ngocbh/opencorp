/** Naming rules: person handles, people's names and handles as Yian reads them, the names of the MCP servers a person
 *  may use, and the names the model sees for host tools. */
import { labelClashes, type LabelForm, labelRefusal, type LabelRefusalCode } from "@ngocbh/yian/run"
import { Handle, OFFICE } from "@opencorp/protocol"

/** The names the office and Yian speak as, which no person may take, or their messages could pass for the office's:
 *  `office`, the author of the office's notes and the driver of the runs it starts; `opencorp`, the built-in agent
 *  and the driver of its shells; and `yian`, the author of Yian's own chat messages. */
export const RESERVED_HANDLES: ReadonlySet<string> = new Set([OFFICE, "opencorp", "yian"])

/** Why a reserved handle can't be a person's. */
const RESERVED = "is reserved for the office itself"

/** Whether `handle`, in any case, is a name the office or Yian speaks as (`RESERVED_HANDLES`). */
export function reservedHandle(handle: string): boolean {
  return RESERVED_HANDLES.has(handle.toLowerCase())
}

/** The problem a person whose handle is reserved has, as the loader and a hire say it. */
export function reservedPerson(handle: string): string {
  return `@${handle} can't be a person: the handle ${RESERVED}`
}

/** Why `handle` can't be a person's handle, or null if it can: it isn't one, or it is reserved. */
export function handleProblem(handle: string): string | null {
  if (reservedHandle(handle)) return RESERVED
  const result = Handle.safeParse(handle)
  if (result.success) return null
  // Only the schema's regex (a constant) leaves; a zod issue's message or the error could carry the input.
  const issue = result.error.issues[0]
  if (issue?.code === "invalid_format" && issue.pattern) return `should match pattern ${issue.pattern}`
  return "isn't a valid handle"
}

/** How two handles Yian finds alike read alike (`LabelForm`), in words. */
const ALIKE: Readonly<Record<LabelForm, string>> = {
  bare_skeleton: "ignoring hyphens and allowing for Unicode lookalikes",
  folded: "ignoring case and width",
  skeleton: "by Unicode's confusables",
  folded_skeleton: "by Unicode's confusables, ignoring case",
  upper_skeleton: "by Unicode's confusables, ignoring case",
}

/** The `labelRefusal` codes that refuse a person's name: a name that is empty or doesn't show as written, as it holds
 *  an invisible or control character, loose whitespace, or a mark that doesn't show. The others (`reserved`, `relay`,
 *  `child`) keep a speaker's label from reading as one only Yian gives, and a name is never a speaker's label: the
 *  office names people to Yian by handle. Yian checks these before those, so a name it refuses for another reason
 *  passed them. */
const NAME_REFUSALS: ReadonlySet<LabelRefusalCode> = new Set([
  "empty",
  "invisible",
  "whitespace",
  "hidden_dot",
  "double_mark",
])

/** An emoji Unicode recommends for general interchange (RGI), which platforms draw as one picture: a joiner, variation
 *  selector or tag character inside one is part of it, so it hides nothing. */
const RGI_EMOJI = /\p{RGI_Emoji}/gv

/** Why `name` can't be a person's name, or null if it can: Yian's reason (`labelRefusal`) when it refuses the name for
 *  one of `NAME_REFUSALS`, with each RGI emoji in it read as one visible character. */
export function nameRefusal(name: string): string | null {
  const refusal = labelRefusal(name.replace(RGI_EMOJI, "x"))
  return refusal !== null && NAME_REFUSALS.has(refusal.code) ? refusal.reason : null
}

/** A problem with the name or handle of the person at `index`: one refused alone (`refused`), or a handle that reads
 *  as an earlier person's (`clash`). `message` names the person, and the earlier one for a clash. */
export interface LabelProblem {
  readonly index: number
  readonly field: "name" | "handle"
  readonly kind: "refused" | "clash"
  readonly message: string
}

/**
 * Each problem with `people`'s names and handles, by person, a name's before a handle's: a name `nameRefusal` refuses,
 * a handle Yian refuses alone (`labelRefusal`), or a handle that reads as an earlier person's (`labelClashes`). Yian
 * tells the people who speak in a run apart by their handles, so a person is refused where they are added, never in a
 * chat later. Names may repeat or read alike: the handle beside a name tells two people apart. A handle that isn't
 * one or is reserved (`handleProblem`), and a handle taken twice, are left to the checks that say so.
 */
export function labelProblems(people: readonly { readonly handle: string; readonly name: string }[]): LabelProblem[] {
  const found = people.map((): LabelProblem[] => [])
  const refused = (i: number, field: LabelProblem["field"], reason: string) =>
    found[i]!.push({ index: i, field, kind: "refused", message: `@${people[i]!.handle}'s ${field} ${reason}` })
  people.forEach((person, i) => {
    const refusal = nameRefusal(person.name)
    if (refusal !== null) refused(i, "name", refusal)
  })
  const checked: number[] = []
  people.forEach((person, i) => {
    if (handleProblem(person.handle) !== null) return
    const refusal = labelRefusal(person.handle)
    if (refusal === null) checked.push(i)
    else refused(i, "handle", refusal.reason)
  })
  for (const clash of labelClashes(checked.map((i) => people[i]!.handle))) {
    const [i, earlier] = [checked[clash.index]!, checked[clash.readsAs]!]
    const [handle, readsAs] = [people[i]!.handle, people[earlier]!.handle]
    if (handle === readsAs) continue
    const message = `@${handle} reads as @${readsAs} ${ALIKE[clash.form]}: Yian can't tell them apart`
    found[i]!.push({ index: i, field: "handle", kind: "clash", message })
  }
  return found.flat()
}

/** A name a person's `permissions.mcp_servers` allows a server by: letters, digits, `-` and `_`, the names Claude
 *  Code's `claude mcp add` takes, which its tool names (`mcp__<server>__<tool>`) keep as they are; and no `__`, which
 *  would make one server's tools read as another's. Any other allows nothing. */
export const MCP_SERVER_NAME = /^(?!.*__)[A-Za-z0-9_-]+$/

/** A name a model can call a tool by: yian refuses a run that would show a model any other. */
export const TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/

/** The name a model sees, and yian records, for `tool` of the host tool group `group`: `<group>_<tool>`. */
export function groupToolName(group: string, tool: string): string {
  return `${group}_${tool}`
}

/**
 * The toolbox's name for `tool` on `assetId`: `cluster-a` + `submit_job` → `cluster_a__submit_job`. A model sees it
 * through the toolbox group, as `shownAssetToolName` says.
 *
 * Ids have no `_` (protocol `Id`), so the mapping is one-to-one and the first `__` always ends the asset part.
 */
export function assetToolName(assetId: string, tool: string): string {
  return `${assetId.replaceAll("-", "_")}__${tool}`
}

/** The name a model sees for `tool` on `assetId`, through the toolbox group: `toolbox_cluster_a__submit_job`. */
export function shownAssetToolName(assetId: string, tool: string): string {
  return groupToolName("toolbox", assetToolName(assetId, tool))
}
