/** The model for learning: the connection in hq's own store, hq/connections/auth.json, asked for with init's picker
 *  the first time, and a ChatGPT subscription's sign-in there, refreshed or asked for again. */
import fs from "node:fs"
import { expect, setDefaultTimeout, test } from "bun:test"
import { AuthError, OAuthCredentials } from "@ngocbh/yian/llm_clients"
import { OFFICE } from "@opencorp/protocol"
import { providerSecrets } from "../../../src/models/check.ts"
import type { Provider } from "../../../src/models/provider.ts"
import { HOW_SIGN_IN, SUBSCRIPTION } from "../../../src/features/setup/onboard.ts"
import { OnboardError } from "../../../src/features/setup/prompts.ts"
import type { ReachPaths } from "../../../src/features/reach/paths.ts"
import { hqConnections, learnProvider } from "../../../src/features/reach/provider.ts"
import { writePrivate } from "../../../src/util/private_files.ts"
import { ACCESS_TOKEN, fakeSubscription, NO_LISTING, REFRESH_TOKEN, Script } from "../setup/helpers.ts"
import { fakeHome, KEY, reachCtx, rejection, subscribed, SUBSCRIBED_LLM, tokens } from "./helpers.ts"

setDefaultTimeout(30_000)

/** A run's config on hq's connection, on `llm`'s provider and model. */
const onHq = (llm: { provider: string; model: string }) => ({ connection: OFFICE, ...llm })

/** `llm` as a check asks the model when its runs ask for a reasoning summary. */
const summarized = (llm: object) => ({ ...llm, openai: { reasoning: { summary: "auto" } } })

test("learnProvider asks with the picker the first time and reuses the saved connection after", async () => {
  const { dir, fake } = fakeHome()
  const { paths } = await reachCtx(dir, fake)
  const ask = new Script(["", KEY, "claude-opus-4-1"])
  const checked: unknown[] = []
  const options = {
    listers: NO_LISTING,
    checkModel: async (p: Provider) => {
      checked.push(p.llm_config)
      return null
    },
  }
  const first = await learnProvider(paths, ask, options)
  expect(ask.seen[0]).toBe(`Learning needs a model. Its connection is kept in ${paths.connections}, readable only by you.`)
  expect(first.llm_config).toEqual(onHq({ provider: "anthropic", model: "claude-opus-4-1" }))
  const store = hqConnections(paths).store
  expect(first.store).toBe(store.path)
  expect(store.secrets(store.require(OFFICE).id)).toEqual([KEY])
  expect(fs.statSync(store.path).mode & 0o777).toBe(0o600)
  expect(fs.statSync(paths.connections).mode & 0o777).toBe(0o700)
  const again = new Script([])
  expect((await learnProvider(paths, again, options)).llm_config).toEqual(first.llm_config)
  expect(again.seen).toEqual([])
  expect(checked).toHaveLength(1)
  fs.writeFileSync(store.path, "{nope", { mode: 0o600 })
  const error = await rejection(learnProvider(paths, new Script([]), options))
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toContain(store.path)
  expect(error.message).toEndWith(`; fix it, or delete ${paths.connections} to set up the model again`)
})

test("the files an older opencorp kept the model in are never read", async () => {
  const { dir, fake } = fakeHome()
  const { paths } = await reachCtx(dir, fake)
  await writePrivate(paths.provider, JSON.stringify({ llm_config: { provider: "anthropic", api_key: KEY } }))
  await writePrivate(paths.auth, "{nope")
  const ask = new Script(["", "sk-ant-new-0123456789", ""])
  const got = await learnProvider(paths, ask, { listers: NO_LISTING, checkModel: async () => null })
  expect(ask.seen[0]).toBe(`Learning needs a model. Its connection is kept in ${paths.connections}, readable only by you.`)
  expect(got.llm_config).toEqual(onHq({ provider: "anthropic", model: "claude-sonnet-4-5" }))
})

test("learnProvider can sign in to a ChatGPT subscription, checks it in a store of its own, and keeps it in hq's", async () => {
  const { dir, fake } = fakeHome()
  const { paths } = await reachCtx(dir, fake)
  const { checked, options } = subscribed()
  // openai, the subscription, its first model.
  const ask = new Script(["openai", "", ""])
  const first = await learnProvider(paths, ask, options)
  expect(ask.seen.slice(0, 3)).toEqual([
    `Learning needs a model. Its connection is kept in ${paths.connections}, readable only by you.`,
    "Model provider",
    HOW_SIGN_IN,
  ])
  // Nothing is added to the run's env: the store holds the sign-in. Its runs ask for the summary its check found.
  const store = hqConnections(paths).store
  expect([first.llm_config, first.env, first.store, first.method]).toEqual([
    summarized(onHq(SUBSCRIBED_LLM)),
    {},
    store.path,
    "subscription",
  ])
  // Checked on the new sign-in in a store of its own in hq/connections, gone once it is saved.
  expect(checked.map((p) => p.llm_config)).toEqual([summarized(onHq(SUBSCRIBED_LLM))])
  expect(checked[0]!.store).not.toBe(store.path)
  expect(fs.existsSync(checked[0]!.store!)).toBe(false)
  expect(fs.statSync(store.path).mode & 0o777).toBe(0o600)
  // What the learning run scrubs from what reaches the model and the terminal, and refuses to save.
  expect(providerSecrets(first)).toEqual(expect.arrayContaining([ACCESS_TOKEN, REFRESH_TOKEN]))
  const again = new Script([])
  const second = await learnProvider(paths, again, options)
  expect(again.seen).toEqual([])
  expect([second.llm_config, second.store]).toEqual([summarized(onHq(SUBSCRIBED_LLM)), store.path])
  expect(checked).toHaveLength(1)
})

/** A home whose hq store holds a subscription on `model`, its token expired. */
async function expiredHome(model = "gpt-5.5") {
  const { dir, fake } = fakeHome()
  const ctx = await reachCtx(dir, fake)
  const connections = hqConnections(ctx.paths)
  connections.ensureDir()
  await connections.store.add(OFFICE, { provider: "openai", credentials: tokens("old", -60), model })
  return { dir, fake, ctx, paths: ctx.paths }
}

/** The tokens hq's store holds for its connection. */
function savedTokens(paths: ReachPaths): readonly string[] {
  const store = hqConnections(paths).store
  return store.secrets(store.require(OFFICE).id)
}

const REFUSED = new AuthError("OpenAI authentication request failed (HTTP 401, refresh_token_expired); sign in again", {
  status: 401,
})

test("an expired sign-in that refreshes is used without asking, its new tokens saved", async () => {
  const { paths } = await expiredHome()
  const fresh = tokens("new", 3600)
  const subscription = fakeSubscription({ refreshed: fresh })
  const ask = new Script([])
  const got = await learnProvider(paths, ask, { listers: NO_LISTING, checkModel: async () => "unused", auth: subscription.auth })
  expect(ask.seen).toEqual([])
  expect(subscription.refreshes.count).toBe(1)
  expect([got.env, got.store]).toEqual([{}, hqConnections(paths).store.path])
  expect(savedTokens(paths)).toContain(fresh.accessToken)
})

test("a sign-in OpenAI refuses to refresh says it expired and signs in again, the old answers the defaults", async () => {
  const { paths } = await expiredHome()
  const subscription = fakeSubscription({ refreshed: REFUSED })
  const checked: unknown[] = []
  // Enter at each question: openai, the subscription, then the model it had.
  const ask = new Script(["", "", ""])
  const got = await learnProvider(paths, ask, {
    listers: NO_LISTING,
    checkModel: async (p) => {
      checked.push(p.llm_config)
      return null
    },
    auth: subscription.auth,
  })
  expect(ask.seen[0]).toBe(
    `${paths.connections} signs in to a ChatGPT subscription, but its sign-in has expired or was revoked` +
      " (OpenAI authentication request failed (HTTP 401, refresh_token_expired)); sign in again.",
  )
  expect(ask.seen).toContain(HOW_SIGN_IN)
  expect(ask.offered.at(-1)).toContain("gpt-5.5")
  const llm = onHq({ provider: "openai", model: "gpt-5.5" })
  expect(checked).toEqual([summarized(llm)])
  expect(got.llm_config).toEqual(summarized(llm))
  expect(savedTokens(paths)).toContain(ACCESS_TOKEN)
  for (const line of ask.seen) expect(line).not.toContain("yian auth")
  expect(SUBSCRIPTION).toBe("ChatGPT subscription")
  // With no one to ask, it says how to start over.
  const unasked = await expiredHome()
  const error = await rejection(
    learnProvider(unasked.paths, new Script([], { interactive: false }), {
      listers: NO_LISTING,
      checkModel: async () => null,
      auth: fakeSubscription({ refreshed: REFUSED }).auth,
    }),
  )
  expect(error).toBeInstanceOf(OnboardError)
  expect(error.message).toStartWith(`${unasked.paths.connections} signs in to a ChatGPT subscription, but its sign-in`)
  expect(error.message).toEndWith("; delete it and run `opencorp hq` again")
})

test("a refresh that may work later stops learning, says to try again later, and keeps the sign-in", async () => {
  const cases: [AuthError, string][] = [
    [new AuthError("OpenAI authentication request failed (could not connect)"), "(could not connect)"],
    [new AuthError("OpenAI authentication request failed (HTTP 429)", { status: 429 }), "(HTTP 429)"],
    [new AuthError("OpenAI authentication request failed (HTTP 503)", { status: 503 }), "(HTTP 503)"],
    [
      new AuthError("OpenAI authentication request failed (HTTP 400, invalid_request)", { status: 400 }),
      "(HTTP 400, invalid_request)",
    ],
  ]
  for (const [refreshed, shown] of cases) {
    const { paths } = await expiredHome()
    const file = hqConnections(paths).store.path
    const before = fs.readFileSync(file, "utf8")
    const ask = new Script([])
    const error = await rejection(
      learnProvider(paths, ask, { listers: NO_LISTING, checkModel: async () => null, auth: fakeSubscription({ refreshed }).auth }),
    )
    expect(error).toBeInstanceOf(OnboardError)
    expect(error.message).toBe(
      `OpenAI didn't refresh the ChatGPT sign-in of connection 'office': OpenAI authentication request failed ${shown};` +
        " try again later",
    )
    expect(ask.seen).toEqual([])
    expect(fs.readFileSync(file, "utf8")).toBe(before)
  }
})

test("only an auth refusal of the refresh signs in again", async () => {
  const refusals = [
    new AuthError("OpenAI authentication request failed (HTTP 400, invalid_grant); sign in again", { status: 400 }),
    new AuthError("OpenAI authentication request failed (HTTP 401)", { status: 401 }),
    new AuthError("OpenAI authentication request failed (HTTP 403)", { status: 403 }),
  ]
  for (const refreshed of refusals) {
    const { paths } = await expiredHome()
    const ask = new Script(["", "", ""])
    await learnProvider(paths, ask, { listers: NO_LISTING, checkModel: async () => null, auth: fakeSubscription({ refreshed }).auth })
    expect(ask.seen[0]).toContain("its sign-in has expired or was revoked")
    expect(ask.seen[0]).toEndWith("; sign in again.")
  }
})

test("a refresh that comes back for another account says so and signs in again", async () => {
  const { paths } = await expiredHome()
  const other = new OAuthCredentials({
    accessToken: "other-access-0123456789",
    refreshToken: "other-refresh-0123456789",
    expiresAt: Date.now() / 1000 + 3600,
    accountId: "another-account-0123456789",
  })
  const ask = new Script(["", "", ""])
  const got = await learnProvider(paths, ask, {
    listers: NO_LISTING,
    checkModel: async () => null,
    auth: fakeSubscription({ refreshed: other }).auth,
  })
  expect(ask.seen[0]).toBe(
    `${paths.connections} signs in to a ChatGPT subscription, but its sign-in refreshed to another ChatGPT account` +
      " (Subscription refresh changed account identity); sign in again.",
  )
  expect(got.store).toBe(hqConnections(paths).store.path)
  expect(savedTokens(paths)).toEqual(expect.arrayContaining([ACCESS_TOKEN, REFRESH_TOKEN]))
  expect(savedTokens(paths)).not.toContain("other-access-0123456789")
})
