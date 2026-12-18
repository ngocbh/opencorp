import { APPROVAL_NO, APPROVAL_YES, approvalAlwaysOption, approvalSessionOption, type Approval } from "@opencorp/protocol"

/** How an approval card shows what it asks to allow: an icon and a title naming what would act (none for a host, which
 *  the card's own title covers), the body's lines, each shown whole, what to look out for in them, and, when the call's
 *  tool says what it acts on, that target (`targetText`). */
export type PermissionPresentation = {
  icon?: string
  title?: string
  lines: string[]
  warning?: string
  target?: TargetText
}

/** A call's target as a card shows it: its JSON, escaped, and how many characters past `TARGET_CHARS` it leaves out
 *  (0 when it shows whole). */
export type TargetText = { text: string; more: number }

/** The most characters of a target a card shows. A card that can't show its target whole doesn't approve its call. */
export const TARGET_CHARS = 4000

/** A UTF-16 code unit outside printable ASCII, which a target shows as its JSON escape. */
const UNPRINTABLE = /[^\x20-\x7e]/g

/** Said under a host with an `xn--` label, which a browser may draw in letters like another's. */
const LOOKALIKE = "An xn-- name is written in another script and may look like another site's: check it."

/** The most characters of another host that waits a card shows. */
const WAITING_CHARS = 40

/** The other hosts a card says wait for an answer too, or null for none. A long one is cut at its start: its end says
 *  whose it is. */
export function waitingHosts(hosts: readonly string[]): string | null {
  if (hosts.length === 0) return null
  const short = (host: string) => (host.length > WAITING_CHARS ? `…${host.slice(1 - WAITING_CHARS)}` : host)
  return `Also waiting: ${hosts.map((host) => short(shownText(host))).join(", ")}`
}

/** The tools that run a command in a shell. */
const SHELLS = new Set(["shell", "workspace_shell", "terminal_run"])

/** Anything but printable ASCII, by code point (a lone surrogate on its own). */
const ODD = /[^\x20-\x7e]/gu

/** `text` with each character outside printable ASCII shown as `<U+XXXX>`, as the office shows a command, so a name
 *  or rule reads as it runs: an invisible or bidi character can't make it read otherwise. */
export function shownText(text: string): string {
  return text.replace(ODD, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`)
}

/**
 * What a card shows of `target`, a call's gate target (Yian's `GatedCall.target`, which the office derives from the
 * validated call): its JSON in printable ASCII, each other UTF-16 unit as its `\uXXXX` escape, as JSON writes the
 * controls, cut to `TARGET_CHARS`. JSON doubles a backslash, so text in the target can't fake an escape; what shows
 * whole parses back to the target. Null for no target. It is shown only: the card's answer binds to its call id.
 */
export function targetText(target: Readonly<Record<string, unknown>> | null | undefined): TargetText | null {
  if (target == null) return null
  const shown = JSON.stringify(target).replace(UNPRINTABLE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
  return { text: shown.slice(0, TARGET_CHARS), more: Math.max(0, shown.length - TARGET_CHARS) }
}

/**
 * The title and body of an approval of `approval.tool`. `shown` is the action as the office shows it, the card's
 * question (odd characters escaped, a script numbered), so what the owner reads is what runs:
 * - a shell command: `# Shell command`, and `$ ` before its first line;
 * - a typed line: `⌨ Type into <shell>`, the line, whether it ends without Enter, and the command it goes into;
 * - a tool card (`kind: "tool"`), whatever its tool's name, and any other tool: `⚙ Call tool <tool>`, and the action;
 *   with what its call acts on (`approval.target`) when its tool says;
 * - a host card (`kind: "host"`): the host, flagged when its name is in another script, which can look like another.
 */
export function permissionPresentation(
  approval: Pick<Approval, "tool" | "args" | "partial" | "into" | "target"> & { kind?: Approval["kind"] },
  shown: string,
): PermissionPresentation {
  const lines = shown === "" ? [] : shown.split("\n")
  if (approval.kind === "tool") {
    const target = targetText(approval.target)
    return { icon: "⚙", title: `Call tool ${shownText(approval.tool)}`, lines, ...(target && { target }) }
  }
  if (approval.kind === "host") {
    const script = shown.split(".").some((label) => label.startsWith("xn--"))
    return { lines, ...(script && { warning: LOOKALIKE }) }
  }
  if (SHELLS.has(approval.tool))
    return { icon: "#", title: "Shell command", lines: lines.map((line, i) => (i === 0 ? `$ ${line}` : `  ${line}`)) }
  if (approval.tool === "terminal_type") {
    const shell = typeof approval.args?.shell === "string" ? shownText(approval.args.shell) : ""
    return {
      icon: "⌨",
      title: shell ? `Type into ${shell}` : "Type into a running command",
      lines: [
        ...(lines.length > 0 ? lines : approval.partial ? [] : ["(Enter alone)"]),
        ...(approval.partial ? ["(without Enter)"] : []),
        ...(approval.into ? [`Into: ${shownText(approval.into)}`] : []),
      ],
    }
  }
  return { icon: "⚙", title: `Call tool ${shownText(approval.tool)}`, lines }
}

/** What a "don't ask again" (`session`) or "always" page says it saves, then each rule whole, one per line; `card` is
 *  its approval's kind. */
export function permissionAlwaysLines(
  kind: "session" | "always",
  rules: readonly string[],
  asker: string,
  card?: Approval["kind"],
): string[] {
  const intro =
    card === "host"
      ? `Always open to @${asker}'s commands, on every port (people/${asker}/person.yaml):`
      : kind === "session"
        ? "These will run without asking for the rest of this session:"
        : `These will always run for @${asker} without asking (people/${asker}/rules.yaml):`
  return [intro, ...rules.map((rule) => `- ${shownText(rule)}`)]
}

/** A card's choices among its own `options`, by the protocol's labels for its `rules` and its agent `asker`: Yes, "don't
 *  ask again" and "always" when the card offers them for those rules, and a No that takes no words. Any other label is
 *  never offered. */
export function permissionOptions(
  options: readonly string[],
  rules: readonly string[],
  asker: string,
): { yes?: string; session?: string; always?: string; no?: string } {
  const offered = (label: string) => (options.includes(label) ? label : undefined)
  const yes = offered(APPROVAL_YES)
  const session = rules.length > 0 ? offered(approvalSessionOption(rules)) : undefined
  const always = rules.length > 0 ? offered(approvalAlwaysOption(rules, asker)) : undefined
  const no = offered(APPROVAL_NO)
  return {
    ...(yes ? { yes } : {}), ...(session ? { session } : {}), ...(always ? { always } : {}), ...(no ? { no } : {}),
  }
}
