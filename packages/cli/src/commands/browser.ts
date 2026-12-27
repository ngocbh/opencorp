import type { Env } from "@opencorp/client/node"
import type { CommandRun } from "../main"
import { type Deps, install, realDeps } from "../office"

const USAGE = "usage: opencorp browser install [--home H]"

/**
 * `opencorp browser install [--home H]`: downloads the browser the office starts for a person granted one
 * (`tools: [browser]`) into the office's folder, once. The report is the install's own, printed unchanged; exits 1
 * when it fails, 2 for anything but `install`.
 */
export function browser(argv: string[], env: Env, deps: Deps = realDeps): Promise<number> {
  const [action, ...rest] = argv
  if (action === "-h" || action === "--help") {
    console.log(USAGE)
    return Promise.resolve(0)
  }
  if (action !== "install") {
    console.error(`${USAGE}\nopencorp browser: ${action === undefined ? "say what to do: install" : `unknown action: ${action}`}`)
    return Promise.resolve(2)
  }
  return install("browser install", rest, env, deps)
}

export const run: CommandRun = (argv, env) => browser(argv, env)
