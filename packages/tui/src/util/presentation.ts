import { logo } from "../logo"
import { display } from "./printable"

const reset = "\x1b[0m"
const bold = "\x1b[1m"
const dim = "\x1b[90m"

function wordmark(pad = "") {
  const draw = (line: string, fg: string, shadow: string, bg: string) =>
    [...line]
      .map((char) => {
        if (char === "_") return `${bg} ${reset}`
        if (char === "^") return `${fg}${bg}▀${reset}`
        if (char === "~") return `${shadow}▀${reset}`
        if (char === " ") return " "
        return `${fg}${char}${reset}`
      })
      .join("")

  return logo.left.map((line, index) => {
    const left = draw(line, dim, "\x1b[38;5;235m", "\x1b[48;5;235m")
    const right = draw(logo.right[index] ?? "", reset, "\x1b[38;5;238m", "\x1b[48;5;238m")
    return `${pad}${left} ${right}`
  })
}

/** What the TUI prints as it leaves a session: its title, who acted on it (`acted`, as `whoActed` says it), and how
 *  to continue it. */
export function sessionEpilogue(input: { title: string; sessionID?: string; acted?: readonly string[] }) {
  const weak = (text: string) => `${dim}${text.padEnd(10, " ")}${reset}`
  const acted = input.acted ?? []
  return [
    ...wordmark("  "),
    "",
    `  ${weak("Session")}${bold}${display(input.title)}${reset}`,
    ...(acted.length > 0 ? [`  ${weak("")}${display(acted.join(" · "))}`] : []),
    `  ${weak("")}Saved. ${bold}/sessions${reset} in this folder brings it back.`,
    `  ${weak("Continue")}${bold}opencorp -s ${input.sessionID}${reset}`,
    "",
  ].join("\n")
}
