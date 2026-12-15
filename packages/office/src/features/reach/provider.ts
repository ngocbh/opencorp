/** The model learning runs on: the connection saved in hq's own store, `hq/connections/auth.json`, else asked for with
 *  init's picker. */
import { OFFICE } from "@opencorp/protocol"
import type { ModelCheck } from "../../models/check.ts"
import { ConnectionGone, Connections } from "../../models/connections.ts"
import { type Provider, ProviderError } from "../../models/provider.ts"
import {
  type Answers,
  askProvider,
  type Listers,
  OPENAI_AUTH,
  signInAgain,
  signInProblem,
  type SubscriptionAuth,
} from "../setup/onboard.ts"
import { OnboardError, type Prompter } from "../setup/prompts.ts"
import type { ReachPaths } from "./paths.ts"

/** hq's own connections: a store of its own in `hq/connections`, apart from any office's, since an HQ may run on a
 *  machine with no office. Its one connection is `office`, the one learning runs on. */
export function hqConnections(paths: ReachPaths): Connections {
  return new Connections(paths.root)
}

/**
 * The model for learning, as its runs get it: the connection saved in hq's store (`hqConnections`), else asked for
 * with init's picker, checked, and saved there. A ChatGPT subscription whose sign-in is missing or can't be used is
 * asked for again. Delete `hq/connections` to forget the model. `auth` and `signal` are the picker's for a device
 * sign-in. Throws `OnboardError` when the store can't be used, naming it.
 */
export async function learnProvider(
  paths: ReachPaths,
  prompter: Prompter,
  options: { listers: Listers; checkModel: ModelCheck; auth?: SubscriptionAuth; signal?: AbortSignal },
): Promise<Provider> {
  const connections = hqConnections(paths)
  const { listers, checkModel, auth = OPENAI_AUTH, signal } = options
  const ask = (last: Answers = {}) =>
    askProvider(connections, prompter, { listers, checkModel, last, signIn: { auth, signal } })
  const again = `fix it, or delete ${connections.dir} to set up the model again`
  let provider: Provider
  try {
    provider = await connections.resolve(OFFICE, null)
  } catch (error) {
    if (error instanceof ConnectionGone) {
      prompter.say(`Learning needs a model. Its connection is kept in ${connections.dir}, readable only by you.`)
      return ask()
    }
    // Its message names the store's file.
    if (error instanceof ProviderError) throw new OnboardError(`${error.message}; ${again}`)
    throw error
  }
  if (provider.method !== "subscription") return provider
  const found = await signInProblem(connections, OFFICE, auth, signal)
  if (found === null) return provider
  const why = `${connections.dir} signs in to a ChatGPT subscription, but ${found.problem}`
  if (!prompter.interactive) throw new OnboardError(`${why}; delete it and run \`opencorp hq\` again`)
  prompter.say(`${why}; ${found.fix}.`)
  return ask(signInAgain(await connections.get(OFFICE)))
}
