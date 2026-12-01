// The office as the app sees it: one client for HQ's /api, who is signed in, and the live state createOfficeSync
// keeps with HQ's snapshot. Follows the TUI's office context (packages/tui/src/context/office.tsx).
import {
  applyCompany,
  createOfficeClient,
  createOfficeSync,
  emptyState,
  OfficeError,
  pauseWhenHidden,
  runEach,
  UnknownDevice,
  type OfficeState,
  type OfficeStatus,
} from "@opencorp/client"
import type { RunSummary } from "@opencorp/protocol"
import { useNavigate } from "@solidjs/router"
import { batch, createContext, createSignal, onCleanup, onMount, useContext, type ParentProps } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { throttle } from "./costs"
import { forgetSession, setSignOutPending, signedOutElsewhere, signOutPending, storedSession } from "./sign-in"
import { hqSnapshot } from "./snapshot"
import { readStored, store } from "./storage"
import { RELOADED_FOR, verdict } from "./version"
import { since, type CostWindow } from "./window"

/** Live updates are applied in one batch per frame, as in the TUI. */
const FLUSH_MS = 16

/** How often the not-built page asks again whether the app has been built. */
const NOT_BUILT_RECHECK_MS = 3_000

/** The statuses a run doesn't move on from. */
const FINAL = new Set<RunSummary["status"]>(["finished", "failed", "interrupted"])

/** Costs are read again on session.updated at most this often. */
const COST_EVERY_MS = 10_000

/** How long Sign out waits for the office to end the session before signing out here anyway. */
const LOGOUT_WAIT_MS = 3_000

/** The cost window the person last picked, kept in localStorage. */
function savedWindow(): CostWindow {
  const w = readStored("localStorage", "hq.window")
  return w === "7d" || w === "30d" ? w : "today"
}

/**
 * The office for this tab: the client, the live state and its connection status, who is signed in, the version check
 * and the cost window. `toSignIn` sends the browser to sign-in once its session is gone.
 */
function createOffice(toSignIn: () => void) {
  const client = createOfficeClient({ baseUrl: "/api" })
  const [state, setState] = createStore<OfficeState>(emptyState())
  const [status, setStatus] = createSignal<OfficeStatus>("connecting")
  /** Why the office's state couldn't be read, while the status is "error". */
  const [error, setError] = createSignal<string>()
  /** Whether the first snapshot is in `state`. */
  const [ready, setReady] = createSignal(false)
  const [me, setMe] = createSignal<string>()
  const [costWindow, setCostWindowSignal] = createSignal<CostWindow>(savedWindow())
  /** Set when the built app can't run against this office: the shell shows a full page instead. */
  const [blocked, setBlocked] = createSignal<"out_of_date" | "not_built">()
  /** Set when this load starts with a sign-out the office didn't hear of: it's sent again before anything else. */
  const pendingSignOut = signOutPending()
  /** Whether a sign-out is waiting for the office. */
  const [signingOut, setSigningOut] = createSignal(false)
  let queue: ((s: OfficeState) => void)[] = []
  let after: (() => void)[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let signedOut = false
  // Set on unmount: a whoami or a read still in flight then must not start or change anything.
  let disposed = false
  let stopPausing: (() => void) | undefined
  let recheck: ReturnType<typeof setTimeout> | undefined

  function flush() {
    timer = undefined
    const fns = queue
    const calls = after
    queue = []
    after = []
    // One bad update mustn't drop the rest, or the callbacks waiting on them.
    batch(() => setState(produce((s) => runEach(fns, s))))
    runEach(calls)
  }
  const mutate = (fn: (s: OfficeState) => void) => {
    if (disposed) return
    queue.push(fn)
    timer ??= setTimeout(flush, FLUSH_MS)
  }
  /** Runs `fn` once the queued changes are in `state`: "online" never shows next to the old snapshot. */
  const whenFlushed = (fn: () => void) => void (timer ? after.push(fn) : fn())

  const costs = throttle(() => void readCosts(), COST_EVERY_MS)
  const snapshot = hqSnapshot(() => since(costWindow()))
  const sync = createOfficeSync({
    client,
    state: () => state,
    mutate,
    // Every snapshot reads the costs too, so the refetch window starts then. The version check runs beside it, on
    // every connect: an office this bundle can't read must still get "out of date", not a snapshot that never comes.
    snapshot: async (c) => (costs.ran(), void checkVersion(), snapshot(c)),
    onStatus: (next, message) => whenFlushed(() => onStatus(next, message)),
  })

  function onStatus(next: OfficeStatus, message?: string) {
    batch(() => {
      setStatus(next)
      setError(message)
    })
    if (next === "online") {
      setReady(true)
      // A tab that missed another's sign-out (asleep, say) sends it now that the office answers.
      if (signOutPending()) void finishPendingSignOut()
      // The first whoami may have failed while the office was down: fill in who is signed in now.
      else if (!me()) void checkSignedIn()
    }
    // The stream's 401 shows as "error": ask who this browser is, and go to sign-in if the session is gone.
    else if (next === "error") void checkSignedIn()
  }

  /** Signs this tab out: forgets the session it kept (unless `keep`), stops the sync, and goes to sign-in. */
  function leave(keep = false) {
    if (signedOut) return
    signedOut = true
    if (!keep) forgetSession()
    sync.stop()
    toSignIn()
  }

  /** Asks the office to end this browser's session, waiting LOGOUT_WAIT_MS at most; whether it's ended. */
  async function endSession(): Promise<boolean> {
    let wait: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        client.logout().then(() => true),
        new Promise<boolean>((done) => (wait = setTimeout(done, LOGOUT_WAIT_MS, false))),
      ])
    } catch (error) {
      if (error instanceof UnknownDevice) return true // the session is gone already
      console.warn("Sign out didn't reach the office", { error })
      return false
    } finally {
      clearTimeout(wait)
    }
  }

  /** Ends this browser's session at the office, then signs out here whatever the office answers. */
  async function signOut() {
    if (signingOut() || signedOut) return
    setSigningOut(true)
    sync.stop()
    const kept = storedSession()
    const ended = await endSession()
    // Another tab signed in meanwhile: that session is the person's choice, so neither mark it for sign-out nor forget
    // it.
    const replaced = storedSession() !== kept
    // The HttpOnly cookie outlives anything this page can clear: a session the office didn't end would sign the next
    // load back in, so that load asks again.
    if (!replaced) setSignOutPending(!ended)
    if (!disposed) leave(replaced)
  }

  /** Sends a sign-out an earlier load or another tab left pending, then signs this tab out whatever the answer. */
  async function finishPendingSignOut() {
    if (signingOut() || signedOut) return
    setSigningOut(true)
    sync.stop()
    if (await endSession()) setSignOutPending(false)
    if (!disposed) leave()
  }

  // The cookie is the browser's, so another tab's sign-out signs this tab out too; a pending one is that tab's (or the
  // next load's) to send.
  const onStorage = (e: StorageEvent) => void (signedOutElsewhere(e) && leave())
  window.addEventListener("storage", onStorage)

  /** Reads who this browser is; a 401 (no session, expired, revoked, a password change, offboarded) is sign-in. */
  async function checkSignedIn() {
    try {
      setMe((await client.whoami()).person)
    } catch (e) {
      if (e instanceof UnknownDevice) leave() // the client maps every 401 to UnknownDevice
    }
  }

  /** Reads /api/health and acts on the verdict: reload once for a new build, or block on a mismatch. */
  async function checkVersion() {
    let health
    try {
      health = await client.health()
    } catch {
      return // the reconnect after this tries again
    }
    if (!("office" in health)) return // only the socket's /health lacks the keys
    const reloadedFor = readStored("sessionStorage", RELOADED_FOR)
    const v = verdict(health, __HQ_BUILD__, { dev: import.meta.env.DEV, reloadedFor })
    // Without the guard stored, a reload could loop: then the tab stays on the build it has.
    if (v === "reload") {
      if (store("sessionStorage", RELOADED_FOR, health.app!.build)) location.reload()
      return
    }
    setBlocked(v === "ok" ? undefined : v)
    // Nothing else would notice the build landing: the stream may be up and quiet.
    clearTimeout(recheck)
    if (v === "not_built" && !disposed) recheck = setTimeout(() => void checkVersion(), NOT_BUILT_RECHECK_MS)
  }

  let costReads = 0
  /** Reads the costs for the window; only the latest read's answer is kept. */
  async function readCosts() {
    if (disposed) return
    const ask = ++costReads
    try {
      const report = await client.costs.since(since(costWindow()))
      if (ask === costReads) mutate((s) => void (s.costs = report))
    } catch (error) {
      console.error("Failed to read costs", { error })
    }
  }
  /** A new window reads at once, and starts a new 10 s window. */
  function setCostWindow(w: CostWindow) {
    store("localStorage", "hq.window", w)
    setCostWindowSignal(w)
    costs.ran()
    void readCosts()
  }
  sync.on("session.updated", () => costs.call())

  const askedFor = new Set<string>()
  /** Reads work item `id` once into `state.workItems` (work_item.* events keep it current after that). */
  function loadWorkItem(id: string) {
    if (disposed || askedFor.has(id) || state.workItems[id]) return
    askedFor.add(id)
    client.workItems.get(id).then(
      (w) => mutate((s) => void (s.workItems[w.id] = w)),
      (error) => {
        // A missing work item stays missing (work_item.created would bring it); anything else is tried again on the
        // next look.
        if (!(error instanceof OfficeError && error.status === 404)) askedFor.delete(id)
        console.error("Failed to read a work item", { id, error })
      },
    )
  }

  /** How each ended run ended, by run id: its final status in Run Logs (finished, failed or interrupted), which says
   *  how a thread that ended ended. */
  const [runEnds, setRunEnds] = createStore<Record<string, RunSummary["status"]>>({})
  const runsAsked = new Set<string>()
  /** Reads run `id`'s status once into `runEnds`, when it is final (run.updated brings it later otherwise). */
  function loadRunEnd(id: string) {
    if (disposed || runsAsked.has(id) || runEnds[id]) return
    runsAsked.add(id)
    client.runs.get(id).then(
      (d) => {
        if (FINAL.has(d.run.status)) setRunEnds(id, d.run.status)
        // Not ended there yet (its index lags): its run.updated, or the next look, brings the end.
        else runsAsked.delete(id)
      },
      (error) => {
        // A missing run stays missing; anything else is tried again on the next look.
        if (!(error instanceof OfficeError && error.status === 404)) runsAsked.delete(id)
        console.error("Failed to read a run", { id, error })
      },
    )
  }
  sync.on("run.updated", (e) => {
    const { run_id: id, status } = e.data as { run_id?: unknown; status?: unknown }
    if (typeof id === "string" && FINAL.has(status as RunSummary["status"])) setRunEnds(id, status as RunSummary["status"])
  })

  let companyReads = 0
  /** Reads the company at a new commit; only the latest read's answer is kept. */
  sync.on("company.updated", (e) => {
    if (e.data.sha && e.data.sha === state.sha) return // the commit the state already holds
    const ask = ++companyReads
    client.company.get().then(
      (view) => void (ask === companyReads && mutate((s) => applyCompany(s, view))),
      (error) => console.error("Failed to read the company", { error }),
    )
  })

  // Vite reports a dynamic import that failed (a rebuild deleted the chunk). No preventDefault: the error must still
  // reach the shell's ErrorBoundary, or lazy() would render nothing.
  const onPreloadError = () => void checkVersion()
  window.addEventListener("vite:preloadError", onPreloadError)

  onMount(async () => {
    if (pendingSignOut) return void (await finishPendingSignOut())
    // Only a 401 signs out; any other failure (the office restarting, say) leaves the stream's backoff to retry, and a
    // later 401 on the stream reaches checkSignedIn through "error".
    await checkSignedIn()
    if (signedOut || disposed) return
    sync.start()
    // A hidden tab lets go of its stream after a minute and takes a fresh snapshot when shown again.
    stopPausing = pauseWhenHidden({ start: () => void (signedOut || signingOut() || sync.start()), stop: sync.stop }, document)
  })
  onCleanup(() => {
    disposed = true
    clearTimeout(recheck)
    window.removeEventListener("vite:preloadError", onPreloadError)
    window.removeEventListener("storage", onStorage)
    sync.stop()
    stopPausing?.()
    clearTimeout(timer)
  })

  /** Who signed this browser in, when it wasn't the signed-in person; pairing and sign-in keep it (rememberSession). */
  const pairedBy = () => {
    try {
      const by = JSON.parse(storedSession() ?? "null")?.issued_by
      return typeof by === "string" && by !== me() ? by : undefined
    } catch {
      return undefined
    }
  }

  return {
    client,
    pendingSignOut,
    state: state as Readonly<OfficeState>,
    status,
    error,
    ready,
    me,
    pairedBy,
    costWindow,
    setCostWindow,
    blocked,
    signOut,
    signingOut,
    checkVersion,
    loadWorkItem,
    runEnds: runEnds as Readonly<Record<string, RunSummary["status"]>>,
    loadRunEnd,
    /** Calls `fn` for each event of `type` once it is applied; returns an unsubscribe (as the sync's `on`). */
    on: sync.on,
  }
}

export type Office = ReturnType<typeof createOffice>
const OfficeContext = createContext<Office>()

/** Gives the shell and the pages the office; rendered inside the router, so it can send a browser to sign-in. */
export function OfficeProvider(props: ParentProps) {
  const navigate = useNavigate()
  const office = createOffice(() => navigate("/sign-in", { replace: true }))
  // Nothing of the company shows while a sign-out from an earlier load is sent again.
  return (
    <OfficeContext.Provider value={office}>
      {office.pendingSignOut ? (
        <p role="status" class="p-8">
          Signing out…
        </p>
      ) : (
        props.children
      )}
    </OfficeContext.Provider>
  )
}

/** The office, inside an OfficeProvider. */
export function useOffice() {
  const office = useContext(OfficeContext)
  if (!office) throw new Error("useOffice needs an OfficeProvider")
  return office
}
