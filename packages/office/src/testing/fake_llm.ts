/** A scripted OpenAI-compatible server (Chat Completions, and the Responses API for scripted replies that ask for it)
 *  for tests that run yian flows in-process or in worker processes. */
import fs from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { ApiKeyCredentials, ConnectionStore } from "@ngocbh/yian/llm_clients"
import { OFFICE } from "@opencorp/protocol"
import type { Login } from "../models/connections.ts"
import { Provider } from "../models/provider.ts"

export const LLM_CONFIG: Readonly<{ provider: "vllm"; model: "stub" }> = Object.freeze({
  provider: "vllm",
  model: "stub",
})
/** yian (like the OpenAI SDK) retries 5xx replies; this header turns that off. */
export const NO_RETRY: Readonly<{ "x-should-retry": "false" }> = Object.freeze({ "x-should-retry": "false" })

/** What `ConnectionStore.add` saves. */
export type ConnectionInput = Parameters<ConnectionStore["add"]>[1]

/**
 * `login` saved as connection `name` (`office` by default) in the Yian store at `store` (made, in a private folder,
 * when missing), or else in a store of its own in a fresh private temp folder; and what a run on it gets, as
 * `Connections.resolve` gives it (with no reasoning summary). Runs given the store reach only its logins.
 */
export async function savedProvider(
  login: ConnectionInput,
  options: { store?: string; name?: string } = {},
): Promise<Provider> {
  const { name = OFFICE } = options
  let file = options.store
  if (file === undefined) file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "opencorp-fake-llm-")), "auth.json")
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const { connection } = await new ConnectionStore(file).add(name, login)
  return Provider.parse({
    llm_config: { connection: name, provider: connection.provider, model: connection.model },
    store: file,
    id: connection.id,
    method: connection.method,
  })
}

export interface ScriptedToolCall {
  name: string
  arguments?: unknown
  id?: string
}

/** One scripted answer: any of `content`, `tool_calls`, `usage`; `match`, a substring the request's messages must
 *  contain; `error`, an HTTP status to return instead, with `error_message` as its message (`scripted error <status>`
 *  by default) and `error_metadata` beside the status as its `code`, as OpenRouter sends them; `hold`, `true` to wait
 *  until `release()`, or at most that many seconds; `hold_after`, for a streamed request, how many pieces of `content`
 *  go out before the hold (none by default); `cut`, for a streamed request, to end the response after the content and
 *  tool calls with no `finish_reason` chunk, usage or `[DONE]` (a stream cut short).
 *
 *  `api: "responses"` makes it a reply of the Responses API (`POST /v1/responses`), which only requests there take,
 *  and its `match` a substring of the whole request body as JSON. It streams `content` and, when the request sets
 *  `reasoning.summary`, `reasoning` as the reasoning item's summary (as OpenAI shares a summary only when asked; else
 *  the item's summary is empty), with `usage.reasoning_tokens`; `tool_calls`, `hold` and `cut` don't apply. */
export interface ScriptedReply {
  api?: "responses"
  content?: string
  reasoning?: string
  tool_calls?: ScriptedToolCall[]
  usage?: { prompt_tokens?: number; completion_tokens?: number; reasoning_tokens?: number; cached_tokens?: number }
  match?: string
  error?: number
  error_message?: string
  error_metadata?: Record<string, unknown>
  hold?: boolean | number
  hold_after?: number
  cut?: true
}

/** A JSON body from the wire: `any`, since its shape is whatever the client sent. */
type Obj = Record<string, any>
/** A held reply's waiter, and its timer when the hold has a limit. */
type Hold = { resolve: () => void; timer?: ReturnType<typeof setTimeout> }

const ROUTES: Record<string, string> = {
  "/v1/chat/completions": "POST",
  "/v1/responses": "POST",
  "/v1/models": "GET",
  "/_script": "POST",
  "/_requests": "GET",
  "/_release": "POST",
}
const PIECES = /\S+\s*|\s+/g

/** Answers with `reply`'s scripted error status and message. */
function sendError(res: http.ServerResponse, reply: ScriptedReply): void {
  const status = Number(reply.error)
  const metadata = reply.error_metadata && { code: status, metadata: reply.error_metadata }
  const error = { message: reply.error_message ?? `scripted error ${status}`, type: "server_error", ...metadata }
  send(res, status, { error }, NO_RETRY)
}

/** Answers `status` with `body` as JSON, unless the client has gone. */
function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.destroyed) return
  res.writeHead(status, { "content-type": "application/json", ...headers })
  res.end(JSON.stringify(body))
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

function usageOf(reply: ScriptedReply): Obj {
  const prompt = reply.usage?.prompt_tokens ?? 10
  const completion = reply.usage?.completion_tokens ?? 5
  const usage: Obj = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
  const cached = reply.usage?.cached_tokens
  return cached === undefined ? usage : { ...usage, prompt_tokens_details: { cached_tokens: cached } }
}

/** A chat-completions server on `127.0.0.1:<free port>` that answers from a script.
 *
 *  A request takes the first queued reply it matches; an unmatched request gets a `500` carrying the request. A
 *  Responses API request takes only a reply scripted for it (`api: "responses"`), and gets a `404` while none is
 *  queued.
 *  Error replies are never retried. `GET /v1/models` lists the one model `LLM_CONFIG` names, and isn't recorded as
 *  a request. Tests script it in-process, or over HTTP with `POST /_script`, `GET /_requests` and `POST
 *  /_release`. */
export class FakeLLM {
  /** `http://127.0.0.1:<port>`. */
  readonly baseUrl: string
  readonly #server: http.Server
  #script: ScriptedReply[] = []
  #requests: Obj[] = []
  #authorizations: (string | null)[] = []
  #holds: Hold[] = []
  #ids = 0
  #closed = false

  private constructor(server: http.Server, baseUrl: string) {
    this.#server = server
    this.baseUrl = baseUrl
  }

  /** Starts a server listening on 127.0.0.1 at a free port. */
  static async start(): Promise<FakeLLM> {
    let fake: FakeLLM | undefined
    const server = http.createServer((req, res) => void fake!.#handle(req, res))
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => resolve())
    })
    fake = new FakeLLM(server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    return fake
  }

  /** Lets every held reply go, ends open connections and stops listening; a second call does nothing. */
  async close(): Promise<void> {
    this.#closed = true
    this.release()
    // Bun's closeAllConnections also stops the listener, so close() then reports it isn't running.
    this.#server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      this.#server.close((error) =>
        error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve(),
      ),
    )
  }

  /** The environment that points yian's `vllm` provider at this server. */
  env(): Record<string, string> {
    return { VLLM_BASE_URL: `${this.baseUrl}/v1` }
  }

  /** This server's endpoint, as a `vllm` connection names it. */
  get endpoint(): string {
    return `${this.baseUrl}/v1`
  }

  /** This server as a login: provider `vllm` at `endpoint`, on `model`, with `apiKey` as its key, or none. */
  login(model: string = LLM_CONFIG.model, apiKey?: string): Login {
    const credentials = apiKey === undefined ? null : new ApiKeyCredentials(apiKey)
    return { provider: LLM_CONFIG.provider, credentials, model, endpoint: this.endpoint }
  }

  /** What `opencorp init --provider-stdin` reads to save this server as the office's connection. */
  providerInput(): string {
    return JSON.stringify({ provider: LLM_CONFIG.provider, model: LLM_CONFIG.model, endpoint: this.endpoint })
  }

  /**
   * This server saved as connection `name` (`office` by default) on `model`, with key `apiKey` or none, in the Yian
   * store at `store` (made, in a private folder, when missing), or else in a store of its own in a fresh private temp
   * folder; and what a run on it gets, as `Connections.resolve` gives it. Runs given the store reach this server, and
   * no other login.
   */
  async provider(options: { store?: string; name?: string; model?: string; apiKey?: string } = {}): Promise<Provider> {
    const { store, name, model = LLM_CONFIG.model, apiKey } = options
    return savedProvider(this.login(model, apiKey), { store, name })
  }

  /** Queues replies, in order. */
  script(...replies: ScriptedReply[]): void {
    this.#script.push(...replies.map((reply) => structuredClone(reply)))
  }

  /** Every chat request body received so far, one per HTTP request. */
  requests(): Record<string, unknown>[] {
    return structuredClone(this.#requests)
  }

  /** The `Authorization` header of each chat request, in order; null where there was none. */
  authorizations(): (string | null)[] {
    return [...this.#authorizations]
  }

  /** Drops the requests received so far, so the next one is `requests()[0]`. */
  forget(): void {
    this.#requests = []
    this.#authorizations = []
  }

  /** The replies still queued. */
  pending(): ScriptedReply[] {
    return structuredClone(this.#script)
  }

  /** Lets every held reply go. */
  release(): void {
    const holds = this.#holds
    this.#holds = []
    for (const hold of holds) {
      clearTimeout(hold.timer)
      hold.resolve()
    }
  }

  /** Waits until `count` requests have arrived and returns them; throws after `timeout` ms. */
  async waitForRequests(count: number, timeout = 10_000): Promise<Record<string, unknown>[]> {
    const deadline = performance.now() + timeout
    for (;;) {
      const seen = this.requests()
      if (seen.length >= count) return seen
      if (performance.now() > deadline) throw new Error(`${seen.length} of ${count} requests arrived`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // A client that has gone makes writes fail; its reply is dropped quietly.
    res.on("error", () => {})
    try {
      const route = new URL(req.url ?? "/", this.baseUrl).pathname
      const method = ROUTES[route]
      if (method === undefined) return send(res, 404, { detail: "Not Found" }, NO_RETRY)
      if (req.method !== method) return send(res, 405, { detail: "Method Not Allowed" }, NO_RETRY)
      if (route === "/v1/chat/completions") return await this.#completions(req, res)
      if (route === "/v1/responses") return await this.#responses(req, res)
      if (route === "/v1/models") {
        return send(res, 200, { object: "list", data: [{ id: LLM_CONFIG.model, object: "model" }] })
      }
      if (route === "/_script") {
        this.script(...(JSON.parse(await readBody(req)) as Obj).replies)
        return send(res, 200, { queued: this.#script.length })
      }
      if (route === "/_requests") return send(res, 200, this.requests())
      this.release()
      send(res, 200, {})
    } catch {
      if (!res.headersSent) send(res, 500, { error: { message: "the fake LLM failed", type: "server_error" } }, NO_RETRY)
      else res.end()
    }
  }

  async #completions(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let body: Obj | undefined
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      // Not JSON: refused below, with JSON that isn't an object.
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      const error = { message: "the request body isn't a JSON object", type: "invalid_request" }
      return send(res, 400, { error }, NO_RETRY)
    }
    this.#requests.push(body)
    this.#authorizations.push(req.headers.authorization ?? null)
    const reply = this.#take(body)
    if (reply === undefined) {
      const error = { message: "no scripted reply matches this request", type: "server_error", request: body }
      return send(res, 500, { error }, NO_RETRY)
    }
    // A streamed reply that holds after some of its content holds once those pieces are out.
    const shownFirst = body.stream && !reply.error ? (reply.hold_after ?? 0) : 0
    if (reply.hold && shownFirst === 0) await this.#hold(reply.hold)
    if (reply.error) return sendError(res, reply)
    const calls = (reply.tool_calls ?? []).map((call) => this.#toolCall(call))
    const finish = calls.length ? "tool_calls" : "stop"
    const created = Math.floor(Date.now() / 1000)
    const model = body.model ?? "stub"
    if (body.stream) {
      if (res.destroyed) return
      const head = { id: "chatcmpl-fake", object: "chat.completion.chunk", created, model }
      const chunk = (delta: Obj, finishReason: string | null = null) => ({
        ...head,
        choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
      })
      const frames: Obj[] = [chunk({ role: "assistant", content: "" })]
      for (const piece of (reply.content ?? "").match(PIECES) ?? []) frames.push(chunk({ content: piece }))
      calls.forEach((call, index) => frames.push(chunk({ tool_calls: [{ index, ...call }] })))
      let done = ""
      if (!reply.cut) {
        frames.push(chunk({}, finish))
        if (body.stream_options?.include_usage) frames.push({ ...head, choices: [], usage: usageOf(reply) })
        done = "data: [DONE]\n\n"
      }
      const wire = (some: Obj[]) => some.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")
      res.writeHead(200, { "content-type": "text/event-stream" })
      if (reply.hold && shownFirst > 0) {
        // The role chunk and the first pieces.
        res.write(wire(frames.slice(0, shownFirst + 1)))
        await this.#hold(reply.hold)
        if (res.destroyed) return
        frames.splice(0, shownFirst + 1)
      }
      res.end(wire(frames) + done)
      return
    }
    const message: Obj = { role: "assistant", content: reply.content || (calls.length ? null : "") }
    if (calls.length) message.tool_calls = calls
    send(res, 200, {
      id: "chatcmpl-fake",
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message, logprobs: null, finish_reason: finish }],
      usage: usageOf(reply),
    })
  }

  /** Removes and returns the first queued Chat Completions reply whose `match` (if any) is in the request's
   *  messages. */
  #take(body: Obj): ScriptedReply | undefined {
    const text = JSON.stringify(body.messages ?? [])
    const index = this.#script.findIndex(
      (reply) => reply.api === undefined && (reply.match === undefined || text.includes(reply.match)),
    )
    return index === -1 ? undefined : this.#script.splice(index, 1)[0]
  }

  /** Answers a Responses API request from the first queued reply scripted for it whose `match` (if any) is in the
   *  request body as JSON: an error, or its reasoning item (its summary only when the request asks for one) and its
   *  message, streamed as OpenAI streams them. */
  async #responses(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let body: Obj | undefined
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      // Not JSON: refused below.
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      const error = { message: "the request body isn't a JSON object", type: "invalid_request" }
      return send(res, 400, { error }, NO_RETRY)
    }
    if (!this.#script.some((reply) => reply.api === "responses")) {
      return send(res, 404, { detail: "Not Found" }, NO_RETRY)
    }
    this.#requests.push(body)
    this.#authorizations.push(req.headers.authorization ?? null)
    const text = JSON.stringify(body)
    const index = this.#script.findIndex(
      (reply) => reply.api === "responses" && (reply.match === undefined || text.includes(reply.match)),
    )
    if (index === -1) {
      const error = { message: "no scripted reply matches this request", type: "server_error", request: body }
      return send(res, 500, { error }, NO_RETRY)
    }
    const reply = this.#script.splice(index, 1)[0]!
    if (reply.error) return sendError(res, reply)
    const id = `resp_fake_${++this.#ids}`
    const summarized = typeof body.reasoning?.summary === "string" && reply.reasoning !== undefined
    const reasoning: Obj = {
      id: `rs_${id}`,
      type: "reasoning",
      summary: summarized ? [{ type: "summary_text", text: reply.reasoning }] : [],
    }
    const content = reply.content ?? ""
    const message: Obj = {
      id: `msg_${id}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: content, annotations: [] }],
    }
    const events: Obj[] = [{ type: "response.created", response: { id, status: "in_progress", output: [] } }]
    const output = reply.reasoning === undefined ? [message] : [reasoning, message]
    output.forEach((item, at) => {
      const added = item === reasoning ? { ...item, summary: [] } : { ...item, content: [] }
      events.push({ type: "response.output_item.added", output_index: at, item: added })
      const pieces = item === reasoning ? (summarized ? reply.reasoning! : "") : content
      const delta = item === reasoning
        ? { type: "response.reasoning_summary_text.delta", summary_index: 0 }
        : { type: "response.output_text.delta", content_index: 0 }
      for (const piece of pieces.match(PIECES) ?? []) {
        events.push({ ...delta, output_index: at, item_id: item.id, delta: piece })
      }
      events.push({ type: "response.output_item.done", output_index: at, item })
    })
    const input = reply.usage?.prompt_tokens ?? 10
    const outputTokens = reply.usage?.completion_tokens ?? 5
    const usage = {
      input_tokens: input,
      output_tokens: outputTokens,
      total_tokens: input + outputTokens,
      output_tokens_details: { reasoning_tokens: reply.usage?.reasoning_tokens ?? 0 },
    }
    const model = body.model ?? "stub"
    events.push({ type: "response.completed", response: { id, status: "completed", model, output, usage } })
    if (res.destroyed) return
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""))
  }

  /** Waits until `release()`, or at most `hold` seconds when it is a positive number. */
  #hold(hold: boolean | number): Promise<void> {
    // A request that finished reading its body after close() released the holds would otherwise start a hold
    // nothing releases, whose timer outlives the test.
    if (this.#closed) return Promise.resolve()
    return new Promise((resolve) => {
      const waiter: Hold = { resolve }
      const seconds = Number(hold)
      if (hold !== true && Number.isFinite(seconds) && seconds > 0) {
        waiter.timer = setTimeout(() => {
          this.#holds = this.#holds.filter((other) => other !== waiter)
          resolve()
        }, seconds * 1000)
      }
      this.#holds.push(waiter)
    })
  }

  #toolCall(call: ScriptedToolCall): Obj {
    const args = call.arguments ?? {}
    return {
      id: call.id || `call_${++this.#ids}`,
      type: "function",
      function: { name: call.name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
    }
  }
}
