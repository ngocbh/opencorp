/**
 * Connection routes: the office's model connections, the models each offers, the default, and subscription sign-ins.
 *
 * Anyone signed in sees them; only those `mayManageConnections` allows add, remove, sign in or change the default,
 * and only the person who started a sign-in sees or cancels it. No reply, log line or event holds a key or token.
 */
import {
  Ack,
  AddConnectionRequest,
  Connection,
  ConnectionList,
  ConnectionLogin,
  ModelList,
  OFFICE,
  SetDefaultConnectionRequest,
  StartLoginRequest,
} from "@opencorp/protocol"
import { ApiKeyCredentials, validateEndpoint } from "@ngocbh/yian/llm_clients"
import type { z } from "zod"
import { identityPath, readIdentity } from "../../runtime/auth/identity.ts"
import {
  azureBaseUrl,
  BadConnectionName,
  commercialAzure,
  ConnectionGone,
  connectionLabel,
  type Login,
  PendingLogin,
  SignInUnheld,
} from "../../models/connections.ts"
import { withSummaries } from "../../models/check.ts"
import { LoginNotFound, LoginsClosed } from "../../models/logins.ts"
import { DEADLINE_MS, DEFAULT_MODELS, KEYLESS, type Listing } from "../../models/models.ts"
import { ProviderError } from "../../models/provider.ts"
import { loadRepo } from "../../company/loader.ts"
import { checkKey, checkModel, checkProvider } from "../../features/setup/onboard.ts"
import { OnboardError } from "../../features/setup/prompts.ts"
import { mayManageConnections } from "../../runtime/permissions/office.ts"
import { RegistryClosed } from "../../runtime/worker/spawn.ts"
import { actingPerson } from "../auth.ts"
import { HttpError, type Params, type Route } from "../http.ts"
import type { Office, RequestContext } from "../office.ts"

type AddBody = z.output<typeof AddConnectionRequest>
type SetDefaultBody = z.output<typeof SetDefaultConnectionRequest>

/** Whether `person` may manage the office's connections: its owner, or a grant in the company at HEAD. */
async function mayManage(office: Office, person: string): Promise<boolean> {
  const identity = await readIdentity(identityPath(office.paths.home))
  // At HEAD: an uncommitted edit grants nothing until it is committed.
  const repo = loadRepo(await office.git.pin(await office.git.head()))
  return mayManageConnections(repo, person, { owner: identity?.handle ?? null })
}

/** The guard of the routes that change connections: 403 unless the asking person may manage them. */
async function checkManage(ctx: RequestContext): Promise<void> {
  if (!(await mayManage(ctx.office, actingPerson(ctx)))) {
    throw new HttpError(403, "forbidden", "managing this office's connections needs its owner or a grant")
  }
}

/** `fn()`, with no such connection as a 404 and one that can't be used as a 409. */
async function guarded<T>(office: Office, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    // ConnectionGone is a ProviderError, so it goes first.
    if (error instanceof ConnectionGone || error instanceof BadConnectionName) {
      throw new HttpError(404, "not_found", error.message)
    }
    if (error instanceof ProviderError) throw unusable(office, error)
    throw error
  }
}

/** The 409 `connection_unusable` for `error`, whose text the office log gets: it can name a file under
 *  office/connections, and an error names the field, not its value. */
function unusable(office: Office, error: ProviderError): HttpError {
  // Quoted, so a newline in the text can't add a line to the log.
  office.log(`a connection can't be used: ${JSON.stringify(error.message)}`)
  return new HttpError(409, "connection_unusable", "the connection can't be used now; see the office log")
}

/** `fn()`, with no such sign-in, or another person's, as a 404. */
async function starters<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof LoginNotFound) throw new HttpError(404, "not_found", error.message)
    throw error
  }
}

/** Every connection, the default, and `canManage`. */
async function connectionList(office: Office, canManage: boolean): Promise<ConnectionList> {
  // The default may be a connection whose file can't be read, and so missing from the list; it is still the default.
  const [found, defaultName] = await guarded(office, () => office.connections.infos())
  return { connections: found, default: defaultName, can_manage: canManage }
}

/** The model a login is checked in its own store on before one is chosen: a store saves none without one, and no
 *  run ever calls it. */
const UNCHOSEN = "unchosen"

/** The login `body` asks for, as `opencorp onboard` builds one, on its model or, without one, `UNCHOSEN`. A provider
 *  `opencorp onboard` doesn't take, a key missing where it needs one (`KEYLESS` providers need none), or a key, model
 *  or endpoint Yian won't take, is a 422 `invalid_connection` saying which; its message never holds the key. */
function loginOf(body: AddBody): Login {
  let login: Login
  try {
    login = requestedLogin(body)
  } catch (error) {
    if (error instanceof OnboardError) throw new HttpError(422, "invalid_connection", error.message)
    throw error
  }
  if (login.endpoint) {
    try {
      validateEndpoint(login.endpoint)
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      // Yian names the field as its config does; the request calls it `endpoint`. Its messages never hold the value.
      throw new HttpError(422, "invalid_connection", error.message.replace(/^base_url\b/, "endpoint"))
    }
  }
  return login
}

/** `loginOf`'s login before Yian's check of its endpoint. Throws `OnboardError` or `HttpError` saying why not. */
function requestedLogin(body: AddBody): Login {
  const endpoint = (body.endpoint ?? "").trim()
  checkProvider(body.provider)
  if (body.model) checkModel(body.model)
  const key = body.api_key
  if (key !== null) checkKey(key)
  else if (!KEYLESS.includes(body.provider)) throw new OnboardError(`api_key is missing; ${body.provider} needs a key`)
  const credentials = key === null ? null : new ApiKeyCredentials(key)
  const model = body.model || UNCHOSEN
  if (body.provider === "azure") {
    if (!endpoint) {
      throw new HttpError(422, "invalid_connection", "an Azure connection needs its endpoint or resource name")
    }
    // Yian's azure client needs an API version the office doesn't have; a resource's v1 endpoint takes the openai
    // client with the key and the deployment as the model.
    return { provider: "openai", credentials, model, endpoint: azureBaseUrl(endpoint) }
  }
  if (endpoint) {
    if (body.provider !== "openai") {
      throw new HttpError(422, "invalid_connection", "only provider azure or openai takes an endpoint")
    }
    if (!body.model) throw new HttpError(422, "invalid_connection", "an OpenAI-compatible endpoint needs a model")
    return { provider: "openai", credentials, model, endpoint }
  }
  return { provider: body.provider, credentials, model, endpoint: null }
}

/**
 * `text` with the endpoint `body` named replaced by "the endpoint" and the model it named by "the model", matched
 * case-insensitively and as whole tokens only.
 */
function scrubInput(text: string, body: AddBody, login: Login): string {
  // Yian refuses a base URL with credentials, so none reaches here. A host printed in its Unicode form isn't matched.
  const names = new Map<string, string>()
  // An id with no letter or digit names nothing, and replacing it would garble the provider's text.
  if (body.model && /[\p{L}\p{N}]/u.test(body.model)) names.set(body.model.toLowerCase(), "the model")
  const endpoint = (body.endpoint ?? "").trim()
  const baseUrl = login.endpoint ?? ""
  const host = URL.parse(baseUrl)?.hostname ?? ""
  // The provider may print the URL normalized, e.g. without a default port.
  const normalized = URL.parse(baseUrl)?.href ?? ""
  for (const url of [endpoint, baseUrl, normalized, host]) {
    // Without a trailing `/`, so the path that follows still reads as one: "the endpoint/chat/completions".
    const name = url.replace(/\/+$/, "")
    if (name) names.set(name.toLowerCase(), "the endpoint")
  }
  if (names.size === 0) return text
  // One pass, longest first, so a replacement is never matched again. A token doesn't continue into a letter, digit,
  // `_` or `-`, yet a sentence's closing period still ends it. Only an edge that is itself a token character is
  // guarded, so a name ending in punctuation still matches before whatever follows it. A model id doesn't continue
  // into a further `.label` either (`gpt-5` in `gpt-5.4`); an endpoint may, since replacing more of a host is harmless.
  const alternatives = [...names.keys()]
    .sort((a, b) => b.length - a.length)
    .map((name) => {
      const before = /^[A-Za-z0-9_]/.test(name) ? "(?<![A-Za-z0-9_.-])" : ""
      const after = /[A-Za-z0-9_]$/.test(name)
        ? names.get(name) === "the model"
          ? "(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])"
          : "(?![A-Za-z0-9_-])"
        : ""
      return before + escapeRegExp(name) + after
    })
  const pattern = new RegExp(alternatives.join("|"), "gi")
  // A letter whose lower case is longer than itself can miss the map; it is still input, so it still goes.
  return text.replace(pattern, (match) => names.get(match.toLowerCase()) ?? "the endpoint")
}

/** `text` as a regular expression that matches it literally. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** A login checked in a store of its own in `office`'s connections folder, as `PendingLogin.create` makes it; a
 *  refusal is a 422 `invalid_connection`, whose message never holds a value, and a folder that can't be used a 409. */
async function pendingOf(office: Office, login: Login, name: string): Promise<PendingLogin> {
  let dir: string
  try {
    dir = office.connections.ensureDir()
  } catch (error) {
    if (error instanceof ProviderError) throw unusable(office, error)
    throw error
  }
  try {
    return await PendingLogin.create(login, name, dir)
  } catch (error) {
    // The office's folder, not the login: as a store that can't be used.
    if (error instanceof SignInUnheld) throw unusable(office, error)
    if (error instanceof ProviderError) throw new HttpError(422, "invalid_connection", error.message)
    throw error
  }
}

/** Adds the connection `body` asks for once its key works, and returns its name; nothing is saved otherwise. The login
 *  is listed and checked in a store of its own, then saved to the office's. */
async function buildAndCheck(office: Office, body: AddBody): Promise<string> {
  let login = loginOf(body)
  const hostLabel = connectionLabel(login)
  // The request's provider names the connection: an Azure resource behind another host is still azure.
  const label = body.provider === "azure" ? "azure" : hostLabel
  let pending = await pendingOf(office, login, label)
  try {
    // Only a commercial Azure resource is known to serve chat wherever it lists deployments; any other endpoint's
    // listing doesn't prove chat, so one reply decides.
    const ownEndpoint = login.endpoint !== null && !commercialAzure(login.endpoint)
    // Listed without the model asked for, which a listing would offer as the connection's own.
    const listed = await office.models.lister(pending.store, pending.name, { deadlineMs: DEADLINE_MS, model: null })
    // Read before anything copies the listing: `refused` isn't enumerable.
    const refused = (listed as Partial<Listing>).refused === true
    // Some gateways refuse their model list yet serve chat, so at an endpoint of the owner's own one reply decides.
    if (refused && hostLabel !== "custom") {
      throw new HttpError(422, "key_refused", `The key didn't work (${listed.error})`)
    }
    if (listed.error && label === "azure" && !body.model) {
      // A deployment is named by its owner, so there is no default to check.
      throw new HttpError(
        422,
        "models_unlisted",
        `Couldn't list the deployments (${listed.error}); name a model to check it with one reply`,
      )
    }
    let needsCheck = true
    const provider = login.provider
    const fallback = label !== "azure" && Object.hasOwn(DEFAULT_MODELS, provider) ? DEFAULT_MODELS[provider]! : null
    let model: string | null = body.model || null
    if (listed.listed) {
      const ids = listed.models.map((m) => m.id)
      model = body.model || fallback || (ids[0] ?? null)
      if (model === null) throw new HttpError(422, "invalid_connection", `${label} lists no model to use; give one`)
      // A host may not list a model it serves, such as an alias of a dated id, so one reply decides.
      needsCheck = ownEndpoint || !ids.includes(model)
    } else if (!body.model && fallback) {
      // Yian has no default model, so the connection is checked, and saved, on this one.
      model = fallback
    }
    if (model === null) throw new HttpError(422, "invalid_connection", `${label} lists no model to use; give one`)
    if (model !== login.model) {
      login = { ...login, model }
      pending.remove()
      pending = await pendingOf(office, login, label)
    }
    if (!needsCheck) {
      // A listing doesn't say whether the model gives a reasoning summary: its check does, once, before any run asks.
      await office.summaries.probe(pending.provider())
    } else {
      let problem: string | null
      // As its runs will call the model: a provider that refuses a reasoning summary has it recorded, and passes.
      const check = withSummaries(office.checkModel, office.connections, () =>
        office.log(
          "a connection's model answers without a reasoning summary, which its provider refused; its runs ask for none",
        ),
      )
      try {
        problem = await check(pending.provider())
      } catch (error) {
        if (error instanceof RegistryClosed) throw new HttpError(503, "stopping", error.message)
        throw error
      }
      if (problem) {
        // The provider's reason is worth showing, but a 422 never echoes what the request named.
        const shown = scrubInput(problem, body, login)
        if (body.model) throw new HttpError(422, "model_refused", `The model didn't answer: ${shown}`)
        // Not input: this model is a default or the listing's first.
        throw new HttpError(422, "model_refused", `The model '${model}' didn't answer: ${shown}; name another model`)
      }
    }
    let name: string
    try {
      name = await office.connections.addFrom(pending, { name: label })
    } catch (error) {
      if (error instanceof ProviderError) throw unusable(office, error)
      throw error
    }
    // Not awaited: the reply doesn't wait for the listings; warm never rejects.
    void office.models.warm()
    return name
  } finally {
    pending.remove()
  }
}

/** Every connection, without keys, and whether the asking person may manage them. */
export async function listConnections(ctx: RequestContext): Promise<ConnectionList> {
  const canManage = await mayManage(ctx.office, actingPerson(ctx))
  return connectionList(ctx.office, canManage)
}

/** Adds an API-key connection whose key works; the connection, without its key. */
export async function add(ctx: RequestContext, _params: Params, body: unknown) {
  const name = await buildAndCheck(ctx.office, body as AddBody)
  return guarded(ctx.office, () => ctx.office.connections.info(name))
}

/** Removes a connection and its sign-in; `office` can't be removed. */
export async function remove(ctx: RequestContext, params: Params): Promise<Ack> {
  const name = params.name!
  if (name === OFFICE) {
    throw new HttpError(
      422,
      "set_up_by_onboard",
      "office is the office's own connection; `opencorp onboard` changes it",
    )
  }
  const { connections, models } = ctx.office
  await guarded(ctx.office, () => connections.remove(name))
  models.invalidate(name)
  // Not awaited: a parked worker on it holds its key until it exits, which the reply doesn't wait for.
  void ctx.office.harness?.connectionsChanged?.()
  // Not awaited: the reply doesn't wait for the listings; warm never rejects.
  void models.warm()
  return { ok: true }
}

/** Makes a connection the one new chats start on; every connection afterwards. */
export async function setDefault(ctx: RequestContext, _params: Params, body: unknown): Promise<ConnectionList> {
  const { connection } = body as SetDefaultBody
  await guarded(ctx.office, () => ctx.office.connections.setDefault(connection))
  return connectionList(ctx.office, true)
}

/** The models a connection offers, kept five minutes; `?refresh=1` lists them again. */
export async function listModels(ctx: RequestContext, params: Params) {
  const refresh = ctx.query.get("refresh") === "1"
  return guarded(ctx.office, () => ctx.office.models.get(params.name!, { refresh }))
}

/** Starts a subscription sign-in that adds a connection once approved; its URL and code to approve it with. */
export async function startLogin(ctx: RequestContext) {
  try {
    return await ctx.office.logins.start({ by: actingPerson(ctx) })
  } catch (error) {
    if (error instanceof LoginsClosed) throw new HttpError(503, "stopping", error.message)
    throw error
  }
}

/** A sign-in the asking person started, as it is now. */
export async function getLogin(ctx: RequestContext, params: Params) {
  return starters(() => ctx.office.logins.get(params.id!, { by: actingPerson(ctx) }))
}

/** Cancels a sign-in the asking person started, saving nothing. */
export async function cancelLogin(ctx: RequestContext, params: Params): Promise<Ack> {
  await starters(() => ctx.office.logins.cancel(params.id!, { by: actingPerson(ctx) }))
  return { ok: true }
}

/** The connection routes, in Python's order: `/connections/login/models` is a sign-in lookup. */
export const ROUTES: readonly Route<RequestContext>[] = [
  // Anyone signed in; `can_manage` says whether they may change them.
  { method: "GET", path: "/connections", reply: ConnectionList, handler: listConnections },
  // Managing routes check the person in their guard, before the body is read.
  {
    method: "POST",
    path: "/connections",
    guard: checkManage,
    body: AddConnectionRequest,
    reply: Connection,
    handler: add,
  },
  {
    method: "PUT",
    path: "/connections/default",
    guard: checkManage,
    body: SetDefaultConnectionRequest,
    reply: ConnectionList,
    handler: setDefault,
  },
  {
    method: "POST",
    path: "/connections/login",
    guard: checkManage,
    body: StartLoginRequest,
    reply: ConnectionLogin,
    handler: startLogin,
  },
  // Only the person who started a sign-in sees or cancels it.
  { method: "GET", path: "/connections/login/:id", reply: ConnectionLogin, handler: getLogin },
  { method: "DELETE", path: "/connections/login/:id", reply: Ack, handler: cancelLogin },
  { method: "DELETE", path: "/connections/:name", guard: checkManage, reply: Ack, handler: remove },
  { method: "GET", path: "/connections/:name/models", reply: ModelList, handler: listModels },
]
