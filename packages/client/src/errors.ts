/** A failed office request: the `ApiError` body, or a response the client couldn't read. */
export class OfficeError extends Error {
  /** How many seconds the office asked the client to wait first (its `Retry-After` header), when it said. */
  retryAfterS?: number
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "OfficeError"
  }
}

/**
 * The office's socket or base URL didn't answer. Over a socket the client can't tell why (no socket, a stale one, no
 * permission all fail alike), so the message doesn't guess; Node callers can look at the path (`socketProblem`).
 */
export class OfficeUnavailable extends OfficeError {
  constructor(
    readonly socket: string,
    cause?: unknown,
    remote = false,
  ) {
    super(
      0,
      "office_unavailable",
      remote ? `can't reach the office at ${socket}` : `can't connect to the office at ${socket}`,
    )
    this.name = "OfficeUnavailable"
    this.cause = cause
  }
}

/** The office took the connection and dropped it before answering; a write may have been applied. */
export class OfficeDropped extends OfficeUnavailable {
  constructor(
    socket: string,
    readonly method: string,
    readonly path: string,
    cause?: unknown,
    remote = false,
  ) {
    super(socket, cause, remote)
    this.name = "OfficeDropped"
    this.message =
      `${method} ${path}: the office dropped the connection before answering` +
      (method === "GET" ? "" : "; the change may have been applied, so check before trying again")
  }
}

/** The office refused the request's device token or browser session, or wanted one (a 401). */
export class UnknownDevice extends OfficeError {
  /** `remote`: the client reached the office at a base URL (a browser, signed in by pairing). */
  constructor(code: string, remote = false) {
    super(
      401,
      code,
      remote
        ? "the office doesn't know this browser: pair this browser again"
        : "the office doesn't know this device: run `opencorp login`",
    )
    this.name = "UnknownDevice"
  }
}

/**
 * This device's token holds characters a request header can't carry, so the client sent nothing. A refusal like
 * `UnknownDevice`, not an office that's away: a retry won't help, logging in again will.
 */
export class BadToken extends OfficeError {
  constructor() {
    super(
      0,
      "bad_token",
      "this device's token can't be sent (it holds characters a token can't have); run `opencorp login --force`",
    )
    this.name = "BadToken"
  }
}

/** The office didn't answer within the request's time limit. */
export class OfficeTimeout extends OfficeError {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly timeoutMs: number,
  ) {
    super(0, "timeout", `${method} ${path}: no answer from the office within ${timeoutMs / 1000} s`)
    this.name = "OfficeTimeout"
  }
}

/** A profile write lost a race: the profile is at `current`, not `expected`. */
export class VersionConflictError extends OfficeError {
  constructor(
    readonly expected: string,
    readonly current: string,
  ) {
    super(409, "version_conflict", `the profile changed (expected ${expected}, now ${current})`)
    this.name = "VersionConflictError"
  }
}

/** Whether `e` is the office's 501 for a route that hasn't landed yet. */
export const isNotImplemented = (e: unknown) => e instanceof OfficeError && e.status === 501

/** Esc, End, a start or a dismiss refused to someone who isn't one of the chat's people. */
export const isNotYourChat = (e: unknown) => e instanceof OfficeError && e.status === 403 && e.code === "not_your_chat"

/** Whether `e` is an office's `404 no_route`: an office older than the route. */
export const isMissingRoute = (e: unknown) => e instanceof OfficeError && e.status === 404 && e.code === "no_route"

/** Whether `e` is a model switch's `409 background_open`: another connection starts a fresh run, which would stop the
 *  employee's background calls, so the office asks for them to end or be cancelled first. */
export const isBackgroundOpen = (e: unknown) =>
  e instanceof OfficeError && e.status === 409 && e.code === "background_open"

/** Whether `e` is a take-back's or a move's `409 already_read`: the run read the message first. */
export const isAlreadyRead = (e: unknown) => e instanceof OfficeError && e.status === 409 && e.code === "already_read"

/** Whether `e` is an image read's `404 media_gone`: the office no longer keeps the image's file. */
export const isMediaGone = (e: unknown) => e instanceof OfficeError && e.status === 404 && e.code === "media_gone"

/** Whether `e` is a company file read's `409 stale_commit`: its `at` is no longer served, so refetch the tree. */
export const isStaleCommit = (e: unknown) => e instanceof OfficeError && e.status === 409 && e.code === "stale_commit"

/** Whether `e` is a company file read's `404 no_file`: the path isn't a file at that commit. */
export const isNoFile = (e: unknown) => e instanceof OfficeError && e.status === 404 && e.code === "no_file"

/** Whether `e` is a company file read's `400 bad_path`: the path isn't repo-relative and `/`-separated. */
export const isBadPath = (e: unknown) => e instanceof OfficeError && e.status === 400 && e.code === "bad_path"

/** Whether `e` is a run page read's `409 unsupported_schema`: the log uses a run-log schema this office can't read. */
export const isUnsupportedSchema = (e: unknown) =>
  e instanceof OfficeError && e.status === 409 && e.code === "unsupported_schema"

/** Whether `e` is a run page read's `404 no_log`: the run has no log (it didn't start, or the log is gone). */
export const isNoLog = (e: unknown) => e instanceof OfficeError && e.status === 404 && e.code === "no_log"

/**
 * What kind of failure `e` is, to tell a new failure from a repeat of the last: the class and status when the office
 * answered or the client refused to send (`BadToken`), "network" when it didn't answer (no answer, a dropped
 * connection), "none" for no failure.
 */
export function failureKind(e: unknown) {
  if (e === undefined) return "none"
  return e instanceof OfficeError && (e.status > 0 || e instanceof BadToken) ? `${e.name} ${e.status}` : "network"
}
