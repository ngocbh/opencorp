// One run's page: its header (what ran, who drove it, when, its links and usage), the state of its log, Overview and
// the Timeline of its node attempts with the detail of the one selected (`?node=<seq>`), Raw and the download, kept
// current by run.updated.
import { isMissingRoute } from "@opencorp/client"
import { OFFICE, type RunDetail, type RunDivider, type RunNode, type RunSummary } from "@opencorp/protocol"
import { A, useSearchParams } from "@solidjs/router"
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from "solid-js"
import { createStore, reconcile, unwrap } from "solid-js/store"
import { throttle } from "../data/costs"
import { useOffice } from "../data/office"
import { useDesktop, useShell } from "../shell"
import { flowText, isThreadRun, shortId, STATUS_DOT, threadRunKind, took, where } from "./format"
import { CopyId, RunsUnavailable } from "./list"
import { liveFollow, shownCalls, type LiveCall } from "./live"
import { NodeDetail } from "./node"
import { Raw, type RawApi } from "./raw"
import { readQueue } from "./queue"
import { detailBounds, detailWidth, readDetailWidth, saveDetailWidth, Splitter, SPLITTER_PX } from "./split"
import {
  dividerText,
  isBoundary,
  linkedView,
  nodeStatus,
  overview,
  pathTo,
  takeNewest,
  timelineTree,
  type TreeItem,
  type TreeRow,
} from "./timeline"

/** Live updates re-read the page at most this often. */
const REFETCH_MS = 1_000
/** A failed node's error is cut to this many characters in the Timeline. */
const ERROR_CHARS = 200
/** Children per read of "Show all". */
const KIDS_PAGE = 50

const MUTED = "text-neutral-500 dark:text-neutral-400"
const RING = "outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 dark:focus-visible:ring-neutral-100"
const LINK = `rounded underline ${RING}`

/** What a log state says when the office sent no message for it. */
const LOG_STATE: Record<RunDetail["log_state"], string> = {
  ok: "",
  missing: "the run log is missing",
  not_started: "no run log: the run didn't start",
  unsupported_schema: "this office can't read this run log",
}

/** A time to the minute, in the browser's locale. */
const at = (t: string) => new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

/** A read's failure: its message. */
type Failure = { message: string }

/** What a tree of node attempts can do for the page around it. */
type TimelineApi = {
  /** Focuses a node's row, or the folded item it's in. */
  focusNode: (seq: number) => void
  /** Opens the items a node is in; false when the tree doesn't show it. */
  reveal: (seq: number) => boolean
}

/** The shown tree's current treeitem, where focus goes when nothing better is left. */
const currentItem = () =>
  document.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden]) [role="tree"] [role="treeitem"][tabindex="0"]') ??
  undefined

/** `/runs/<id>[?node=<seq>]`: one run's header, log state, Overview and the Timeline with node detail, and Raw, read from
 *  the office and kept current. `inThread`: it shows on its thread's page, so its header doesn't link there. */
export function RunPage(props: { id: string; inThread?: boolean }) {
  const office = useOffice()
  // Stores reconciled by key: a refetch updates the page in place, so focus and folds stay where they were.
  const [detail, setDetail] = createStore<{ value?: RunDetail; kids?: RunSummary[] }>({})
  const [log, setLog] = createStore({
    nodes: [] as RunNode[],
    dividers: [] as RunDivider[],
    next: null as number | null,
    dropped: false,
    loaded: false,
  })
  const [failure, setFailure] = createSignal<Failure>()
  /** The office has no runs routes (it's older than Run Logs): live updates don't read again until it reconnects. */
  const [unavailable, setUnavailable] = createSignal(false)
  const [kidsError, setKidsError] = createSignal<string>()
  const [kidsLoading, setKidsLoading] = createSignal(false)
  const apis: Partial<Record<Tab, TimelineApi>> = {}

  // The node whose detail shows, by seq, so a refetch that updates it (open, then succeeded) shows the update.
  const [selected, setSelected] = createSignal<number>()
  const selectedNode = () => {
    const seq = selected()
    return seq === undefined ? undefined : log.nodes.find((n) => n.seq === seq)
  }
  /** The row that opened node detail, where focus goes back when it closes. */
  let opener: HTMLElement | undefined
  /** Where focus goes when node `seq`'s detail closes: the row that opened it while it shows (not in a tab since
   *  hidden), else that node's row in the view shown, else that view's current row, else its tab. */
  const returnTo = (seq: number) => {
    if (opener?.isConnected && !opener.closest("[hidden]")) return opener
    const panel = '[role="tabpanel"]:not([hidden])'
    return (
      document.querySelector<HTMLElement>(`${panel} [role="treeitem"][data-key="n:${seq}"]`) ??
      currentItem() ??
      document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
      undefined
    )
  }
  // The node shown is in the address, so a link opens it.
  const [params, setParams] = useSearchParams<{ node?: string }>()
  const showIn = (seq: number | undefined) =>
    setParams({ node: seq === undefined ? undefined : String(seq) }, { replace: true, scroll: false })
  function select(node: RunNode, row: HTMLElement) {
    opener = row
    setSelected(node.seq)
    showIn(node.seq)
  }
  // On a phone node detail is a sheet over the whole screen: nothing behind it can take focus.
  const desktop = useDesktop()
  const sheet = () => !desktop() && !!selectedNode()
  const shell = useShell()
  createEffect(() => shell?.setCovered(sheet()))
  onCleanup(() => shell?.setCovered(false))

  // On a desktop node detail sits beside the Timeline at the width this browser chose (null: half), clamped to the
  // room the page has; or, expanded, over the Timeline's width too.
  const [chosen, setChosen] = createSignal(readDetailWidth())
  const [room, setRoom] = createSignal(0)
  const bounds = () => detailBounds(room())
  const width = () => detailWidth(chosen(), room())
  const [expandedSignal, setExpanded] = createSignal(false)
  // Only while a node's detail shows: one that leaves (gone from a refetch) doesn't keep the Timeline hidden.
  const expanded = () => desktop() && expandedSignal() && !!selectedNode()
  const detailId = createUniqueId()
  /** Keeps the row holding the Timeline and node detail measured, and gives it node detail's width. */
  function measure(row: HTMLDivElement) {
    const observer = new ResizeObserver(() => setRoom(Math.max(0, row.clientWidth - SPLITTER_PX)))
    observer.observe(row)
    onCleanup(() => observer.disconnect())
    // Through the CSSOM: the CSP forbids style attributes.
    createEffect(() => row.style.setProperty("--detail-w", `${width()}px`))
  }
  function closeDetail() {
    batch(() => {
      setExpanded(false)
      setSelected(undefined)
    })
    showIn(undefined)
  }

  // Reads run one at a time, so a refetch and an older page never interleave; a keyed read waiting to start isn't
  // queued again.
  const queue = readQueue()
  let disposed = false
  onCleanup(() => (disposed = true))

  /** Queues `read`; its failure shows inline (unless the office has no runs routes), and a later success clears it. */
  function enqueue(read: () => Promise<void>, key?: string) {
    queue(async () => {
      if (disposed) return
      try {
        await read()
        if (disposed) return
        setFailure(undefined)
        setUnavailable(false)
      } catch (e) {
        if (disposed) return
        const missing = isMissingRoute(e)
        setUnavailable(missing)
        const message = e instanceof Error ? e.message : String(e)
        setFailure(missing ? undefined : { message })
      }
    }, key)
  }

  /** Shows `nodes`, `dividers` and the older pages' cursor, each node and divider updated in place by its seq. */
  function show(s: { nodes: RunNode[]; dividers: RunDivider[]; next: number | null; dropped: boolean }) {
    for (const n of s.nodes) live.seen(n.end_seq ?? n.seq)
    for (const d of s.dividers) live.seen(d.seq)
    setLog("nodes", reconcile(s.nodes, { key: "seq" }))
    setLog("dividers", reconcile(s.dividers, { key: "seq" }))
    setLog({ next: s.next, dropped: s.dropped, loaded: true })
  }

  /** Reads the header, then (once the log can be read) the newest node page, and "Show all"'s children if shown. */
  function refresh() {
    enqueue(async () => {
      const d = await office.client.runs.get(props.id)
      if (disposed) return
      setDetail("value", reconcile(d, { key: "run_id" }))
      if (detail.kids) await readKids()
      if (d.log_state !== "ok") return
      const page = await office.client.runs.nodes(props.id)
      if (disposed) return
      show(takeNewest(log.loaded ? unwrap(log) : undefined, page))
    }, "refresh")
  }

  /** Reads the next older node page and appends it. */
  function older() {
    const before = log.next
    if (before == null) return
    enqueue(async () => {
      const page = await office.client.runs.nodes(props.id, before)
      // A refresh that read the whole Timeline since has nothing older to add.
      if (disposed || log.next !== before) return
      // The button goes once the oldest page is in: focus moves to the first node it brought, not to the page.
      const handOff = !!document.activeElement?.closest("[data-older]") && page.next_before == null
      show({
        nodes: [...unwrap(log.nodes), ...page.nodes],
        dividers: [...unwrap(log.dividers), ...(page.dividers ?? [])],
        next: page.next_before ?? null,
        dropped: !!page.dropped,
      })
      if (handOff && page.nodes.length) apis[tab()]?.focusNode(page.nodes[0]!.seq)
    })
  }

  /** Reads every run started from this one: "Show all", the pages past the newest 200 the header holds. */
  async function readKids() {
    try {
      const shown = unwrap(detail.value?.run.children ?? [])
      let kids = [...shown]
      let before = shown.at(-1)?.run_id
      do {
        const page = await office.client.runs.children(props.id, { before, limit: KIDS_PAGE })
        kids = [...kids, ...page.runs]
        before = page.next ?? undefined
      } while (before)
      if (disposed) return
      setDetail("kids", reconcile(kids, { key: "run_id" }))
      setKidsError(undefined)
    } catch (e) {
      if (!disposed) setKidsError(`Couldn't read the runs under this one: ${e instanceof Error ? e.message : String(e)}.`)
    }
  }
  /** "Show all": reads the children once, however often it's pressed while the read waits or runs. */
  function showAll() {
    if (kidsLoading()) return
    setKidsLoading(true)
    enqueue(async () => {
      try {
        await readKids()
      } finally {
        if (!disposed) setKidsLoading(false)
      }
    }, "kids")
  }

  const refetch = throttle(() => {
    if (disposed) return
    refresh()
    rawApi?.refresh()
  }, REFETCH_MS)

  // While the run is running the page follows its live stream: a record re-reads the page (the office maps records to
  // nodes), and the model calls in flight show in node detail. It starts once the Timeline has read the log, so a
  // stream doesn't send the records the page already has.
  const [liveCalls, setLiveCalls] = createSignal<LiveCall[]>([])
  const live = liveFollow({
    open: (after, handler) => office.client.runs.live(props.id, handler, { after }),
    onRecord: () => refetch.call(),
    onCalls: setLiveCalls,
  })
  onCleanup(() => live.dispose())
  createEffect(on(() => (log.loaded ? detail.value?.run.status : undefined), (s) => s && live.status(s)))

  onMount(() => {
    refetch.call()
    // An office without the runs routes won't grow them until it restarts: live updates don't read it again.
    const off = office.on("run.updated", (e) => {
      if (e.data.run_id === props.id && log.loaded && typeof e.data.status === "string") live.status(e.data.status)
      if (!unavailable() && (e.data.run_id === props.id || e.data.parent_run_id === props.id)) refetch.call()
    })
    onCleanup(off)
  })
  // Events missed while the office was away, or an office without the runs routes restarted (updated, perhaps): read
  // again once it's back. Not deferred, so a page opened while the office is away knows the status it opened with
  // (`before` is undefined only on this first run).
  createEffect(on(office.status, (now, before) => void (now === "online" && before !== undefined && before !== "online" && refetch.call())))

  /** What the log status says while the log can't be read, or nothing once it can. */
  const logStatus = (): string | undefined => {
    const d = detail.value
    if (!d || d.log_state === "ok") return undefined
    const run = d.run
    if (d.log_state === "not_started" && (run.status === "idle" || run.status === "waiting")) return "idle, not started yet"
    return d.log_message || LOG_STATE[d.log_state]
  }

  // Overview, the Timeline and Raw; Raw reads its first page when it's first shown, and each keeps its place after.
  const [tab, setTab] = createSignal<Tab>("overview")
  const [rawShown, setRawShown] = createSignal(false)
  let rawApi: RawApi | undefined
  function chooseTab(to: Tab) {
    setTab(to)
    if (to === "raw") setRawShown(true)
  }
  const tabsId = createUniqueId()

  // A link to a node opens it once the page has read it: in the view shown, or in the Timeline when Overview hides it.
  /** The older page last read for a link, so each is read once. */
  let pagedFor: number | null = null
  createEffect(
    on(
      // Again as older pages come in: the node may be on one.
      () => [log.loaded, params.node, log.nodes.length] as const,
      ([loaded, wanted]) => {
        if (!loaded || !wanted || !/^[0-9]+$/.test(wanted) || selected() === Number(wanted)) return
        const seq = Number(wanted)
        if (!log.nodes.some((n) => n.seq === seq)) {
          // On an older page: read the pages before the ones read until it comes, or there are none.
          if (log.next != null && seq < log.next && pagedFor !== log.next) {
            pagedFor = log.next
            older()
          }
          return
        }
        if (tab() === "overview" && linkedView(unwrap(log.nodes), unwrap(log.dividers), seq) === "timeline")
          chooseTab("timeline")
        apis[tab()]?.reveal(seq)
        setSelected(seq)
      },
    ),
  )

  return (
    <div>
      <div inert={sheet()}>
        <Show when={unavailable()}>
          <div class="px-1">
            <RunsUnavailable />
          </div>
        </Show>
        <Show when={failure()}>
          {(f) => (
            <div class="flex items-center gap-2 px-4 pt-3 text-sm">
              <p role="alert">
                {`Couldn't read the run: ${f().message}.`}
              </p>
              <button type="button" class={LINK} onClick={() => refresh()}>
                Retry
              </button>
            </div>
          )}
        </Show>
        <Show when={detail.value}>
          {(d) => (
            <Header
              detail={d()}
              inThread={props.inThread ?? false}
              kids={detail.kids}
              kidsError={kidsError()}
              kidsLoading={kidsLoading()}
              onShowAll={showAll}
            />
          )}
        </Show>
      </div>
      <Show when={detail.value}>
        {(d) => (
          <div ref={measure} class="flex">
            <div class="min-w-0 flex-1 space-y-2 p-4 max-md:px-3" inert={sheet()} hidden={expanded()}>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <Show when={d().log_state === "ok"} fallback={<h3 class="text-sm font-semibold">Timeline</h3>}>
                  <Tabs id={tabsId} tab={tab()} onTab={chooseTab} />
                </Show>
                {/* The log downloads even when this office can't read it for the Timeline or Raw. */}
                <Show when={d().log_state === "ok" || d().log_state === "unsupported_schema"}>
                  <a download={`${props.id}.jsonl`} href={office.client.runs.logUrl(props.id)} class={`text-sm ${LINK}`}>
                    Download
                  </a>
                </Show>
              </div>
              <Show when={logStatus()}>
                {(text) => (
                  <p role="status" aria-label="Log" class={`text-sm ${MUTED}`}>
                    {text()}
                  </p>
                )}
              </Show>
              <Show when={d().log_state === "ok"}>
                <For each={TREES}>
                  {([view, label, rows]) => (
                    <div
                      role="tabpanel"
                      id={`${tabsId}-${view}-panel`}
                      aria-labelledby={`${tabsId}-${view}`}
                      hidden={tab() !== view}
                      class="space-y-2"
                    >
                      <Show when={log.loaded}>
                        <Show
                          when={log.nodes.length}
                          fallback={<p class={`text-sm ${MUTED}`}>No node has started yet.</p>}
                        >
                          <NodeTree
                            label={label}
                            rows={rows(log.nodes, log.dividers)}
                            api={(a) => (apis[view] = a)}
                            selected={selected()}
                            onSelect={select}
                          />
                        </Show>
                        <Show when={log.next != null}>
                          <button data-older type="button" onClick={older} class={`text-sm ${LINK}`}>
                            Older nodes
                          </button>
                        </Show>
                        <Show when={log.dropped && log.next == null}>
                          <p class={`text-sm ${MUTED}`}>older nodes: see Raw</p>
                        </Show>
                      </Show>
                    </div>
                  )}
                </For>
                <Show when={rawShown()}>
                  <div
                    role="tabpanel"
                    id={`${tabsId}-raw-panel`}
                    aria-labelledby={`${tabsId}-raw`}
                    hidden={tab() !== "raw"}
                  >
                    <Raw runId={props.id} api={(a) => (rawApi = a)} />
                  </div>
                </Show>
              </Show>
            </div>
            <Show when={selectedNode()}>
              {(node) => (
                // On a desktop as tall as the row, so the splitter runs its whole height while node detail stays in
                // view as the page scrolls; on a phone node detail is a fixed sheet and this holds nothing in the flow.
                <div class={`md:flex md:self-stretch ${expanded() ? "md:min-w-0 md:flex-1" : "md:shrink-0"}`}>
                  <Show when={desktop() && !expanded()}>
                    <Splitter
                      controls={detailId}
                      value={width()}
                      min={bounds().min}
                      max={bounds().max}
                      onResize={(w) => setChosen(detailWidth(w, room()))}
                      onCommit={() => saveDetailWidth(chosen())}
                      onReset={() => {
                        setChosen(null)
                        saveDetailWidth(null)
                      }}
                    />
                  </Show>
                  <NodeDetail
                    id={detailId}
                    runId={props.id}
                    node={node()}
                    detail={d()}
                    modal={!desktop()}
                    onClose={closeDetail}
                    returnTo={returnTo}
                    expanded={expanded()}
                    onExpand={setExpanded}
                    live={d().run.status === "running" ? shownCalls(liveCalls(), node().node_id) : []}
                  />
                </div>
              )}
            </Show>
          </div>
        )}
      </Show>
    </div>
  )
}

/** The run page's views of its log: Overview, the Timeline without its trivial nodes, first. */
type Tab = "overview" | "timeline" | "raw"
const TABS: [Tab, string][] = [
  ["overview", "Overview"],
  ["timeline", "Timeline"],
  ["raw", "Raw"],
]
/** The views that are trees of node attempts, with each one's rows. */
const TREES: [Tab, string, (nodes: RunNode[], dividers: RunDivider[]) => TreeRow[]][] = [
  ["overview", "Overview", overview],
  ["timeline", "Timeline", timelineTree],
]

/** The Overview, Timeline and Raw tabs: the WAI-ARIA tabs pattern, the arrow keys moving between them. */
function Tabs(props: { id: string; tab: Tab; onTab: (tab: Tab) => void }) {
  const buttons = new Map<Tab, HTMLButtonElement>()
  function onKey(e: KeyboardEvent) {
    const i = TABS.findIndex(([t]) => t === props.tab)
    let to: number | undefined
    if (e.key === "ArrowRight") to = (i + 1) % TABS.length
    else if (e.key === "ArrowLeft") to = (i + TABS.length - 1) % TABS.length
    else if (e.key === "Home") to = 0
    else if (e.key === "End") to = TABS.length - 1
    else return
    e.preventDefault()
    const [tab] = TABS[to]!
    props.onTab(tab)
    buttons.get(tab)?.focus()
  }
  return (
    <div role="tablist" aria-label="The log" onKeyDown={onKey} class="flex gap-1">
      <For each={TABS}>
        {([tab, label]) => (
          <button
            ref={(el) => buttons.set(tab, el)}
            type="button"
            role="tab"
            id={`${props.id}-${tab}`}
            aria-selected={props.tab === tab}
            aria-controls={`${props.id}-${tab}-panel`}
            tabindex={props.tab === tab ? 0 : -1}
            onClick={() => props.onTab(tab)}
            class={`rounded px-2 py-1 text-sm font-semibold ${RING} ${
              props.tab === tab
                ? "bg-neutral-200/70 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-50"
                : `${MUTED} hover:bg-neutral-100 dark:hover:bg-neutral-900`
            }`}
          >
            {label}
          </button>
        )}
      </For>
    </div>
  )
}

/** One fact of the header: a label and its value, side by side on a desktop and stacked on a phone. */
function Fact(props: { label: string; children: JSX.Element }) {
  return (
    <div class="flex gap-4 max-md:flex-col max-md:gap-0">
      <dt class={`w-24 shrink-0 ${MUTED} max-md:text-xs`}>{props.label}</dt>
      <dd class="min-w-0 wrap-anywhere">{props.children}</dd>
    </div>
  )
}

/** A link to another run, by its short id or `label`. */
const RunLink = (props: { id: string; label?: string }) => (
  <A href={`/runs/${props.id}`} class={`${props.label ? "" : "font-mono"} ${LINK}`}>
    {props.label ?? shortId(props.id)}
  </A>
)

/** The run's header: what ran and at which version, its status, who drove it, when, its links, usage and session. */
function Header(props: {
  detail: RunDetail
  inThread: boolean
  kids?: RunSummary[]
  kidsError?: string
  kidsLoading: boolean
  onShowAll: () => void
}) {
  const run = () => props.detail.run
  // "Show all"'s read, once it holds more than the summary's newest 200.
  const kids = () => {
    const all = props.kids
    const some = run().children ?? []
    return all && all.length > some.length ? all : some
  }
  const total = () => Math.max(run().children_total ?? 0, kids().length)
  const usage = () => props.detail.usage
  const fingerprint = () => props.detail.flow_fingerprint
  // Where the run is, as the list says it, unless that repeats the status word or (once finished) the "took" below;
  // and its reason, when that says more.
  const place = () => {
    const text = where(run())
    return text && text !== run().status && run().status !== "finished" ? text : null
  }
  const reason = () => (run().reason && run().reason !== place() ? run().reason : null)
  return (
    <section aria-label="Run" class="space-y-3 border-b border-neutral-200 p-4 max-md:px-3 dark:border-neutral-800">
      <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 class="text-lg font-semibold">{flowText(run())}</h2>
        <span class={`font-mono text-xs wrap-anywhere ${MUTED}`}>{run().flow_path}</span>
      </div>
      <dl class="space-y-1.5 text-sm">
        <Fact label="Status">
          <span class="inline-flex items-center gap-1.5">
            <span aria-hidden="true" class={`size-2 shrink-0 rounded-full ${STATUS_DOT[run().status]}`} />
            {run().status}
          </span>
          <Show when={place()}>{(text) => <> · {text()}</>}</Show>
          <Show when={reason()}>{(text) => <span class={MUTED}> · {text()}</span>}</Show>
        </Fact>
        <Fact label="Version">
          <Show when={fingerprint()}>
            {(fp) => (
              <>
                flow{" "}
                <span class="font-mono" title={fp()}>
                  {fp().slice(0, 12)}
                </span>{" "}
                ·{" "}
              </>
            )}
          </Show>
          commit{" "}
          <span class="font-mono" title={props.detail.repo_commit}>
            {props.detail.repo_commit.slice(0, 12)}
          </span>
        </Fact>
        <Fact label="Run">
          <span class="inline-flex flex-wrap items-center gap-1">
            <span class="font-mono">{run().run_id}</span>
            <CopyId id={run().run_id} />
          </span>
        </Fact>
        <Fact label="People">
          driven by {run().driver === OFFICE ? "office" : `@${run().driver}`}
          <Show when={(run().participants ?? []).length}>
            <span class={MUTED}> · with </span>
            {(run().participants ?? []).join(", ")}
          </Show>
        </Fact>
        <Fact label="When">
          launched {at(run().launched_at)}
          <Show when={run().ended_at}>{(end) => <> · ended {at(end())}</>}</Show>
          <Show when={run().ended_at}> · took {took(run())}</Show>
        </Fact>
        <Show when={props.detail.parent || run().replaces || run().replaced_by || total() > 0}>
          <Fact label="Links">
            <span class="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Show when={props.detail.parent}>{(p) => <RunLink id={p().run_id} label={`parent ${shortId(p().run_id)}`} />}</Show>
              <Show when={run().replaces}>{(id) => <RunLink id={id()} label={`replaces …${id().slice(-4)}`} />}</Show>
              <Show when={run().replaced_by}>{(id) => <RunLink id={id()} label={`replaced by …${id().slice(-4)}`} />}</Show>
            </span>
            <Show when={kids().length}>
              <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                <span class={MUTED}>started from it:</span>
                <For each={kids()}>{(kid) => <RunLink id={kid.run_id} />}</For>
                <Show when={total() > kids().length}>
                  <button type="button" disabled={props.kidsLoading} onClick={() => props.onShowAll()} class={LINK}>
                    {props.kidsLoading ? "reading…" : `Show all ${total()}`}
                  </button>
                </Show>
              </div>
            </Show>
            <Show when={props.kidsError}>
              {(message) => (
                <p role="alert" class="text-red-700 dark:text-red-400">
                  {message()}
                </p>
              )}
            </Show>
          </Fact>
        </Show>
        <Fact label="Usage">
          <Show when={usage()} fallback={<span class={MUTED}>usage not recorded</span>}>
            {(u) =>
              `${u().input_tokens.toLocaleString()} in · ${u().output_tokens.toLocaleString()} out · $${u().usd.toFixed(4)}`
            }
          </Show>
        </Fact>
        <Fact label="Session">
          <span class="inline-flex flex-wrap items-center gap-1">
            <Show
              when={isThreadRun(run()) && !props.inThread}
              fallback={
                <>
                  {isThreadRun(run()) ? threadRunKind(run()) : "session"}{" "}
                  <span class="font-mono">{shortId(run().session_id)}</span>
                  {isThreadRun(run()) ? "" : " in the TUI"}
                </>
              }
            >
              <A href={`/threads/${run().session_id}`} class={LINK}>
                {threadRunKind(run())} <span class="font-mono">{shortId(run().session_id)}</span>
              </A>
            </Show>
            <CopyId id={run().session_id} label="Copy session id" />
          </span>
        </Fact>
      </dl>
      <p class={`text-xs ${MUTED}`}>Every signed-in human can read every run log, as it is stored.</p>
    </section>
  )
}

/** A node status's color: open shows as live, failed as an error. */
const STATUS_TEXT: Partial<Record<RunNode["status"], string>> = {
  open: "text-green-700 dark:text-green-400",
  failed: "text-red-700 dark:text-red-400",
  restarted: MUTED,
}

/** A visible treeitem: its key, and the key of the item it's under. */
type Visible = { key: string; parent?: string }

/**
 * A tree of node attempts (the Timeline's or Overview's rows): newest first, an iteration's nodes under it (the latest
 * open, the rest folded) and a flow call's under its row (folded), and the resume dividers, each describing the item
 * after it. The WAI-ARIA tree pattern with nested groups and a roving tabindex, its keys moving over the visible
 * items only.
 */
function NodeTree(props: {
  /** Its accessible name: its tab's. */
  label: string
  rows: TreeRow[]
  api?: (api: TimelineApi) => void
  /** The seq of the node whose detail shows. */
  selected?: number
  /** Opens a node's detail, from its row. */
  onSelect: (node: RunNode, row: HTMLElement) => void
}) {
  const uid = createUniqueId()
  // Built once per change of the nodes: reading `props.rows` builds them anew each time.
  const rows = createMemo(() => props.rows)
  /** Every item at any depth, by key. */
  const byKey = createMemo(() => {
    const map = new Map<string, TreeItem>()
    const add = (it: TreeItem) => {
      map.set(it.key, it)
      it.children.forEach(add)
    }
    for (const r of rows()) if (r.type === "item") add(r.item)
    return map
  })
  const rowKey = (r: TreeRow) => (r.type === "item" ? r.item.key : `d:${r.divider.seq}`)
  const keys = createMemo(() => rows().map(rowKey))
  const rowOf = createMemo(() => new Map(rows().map((r) => [rowKey(r), r])))
  // An iteration's fold is kept for each of its nodes, so it holds when the iteration gains nodes: newer ones live,
  // or older ones from an older page (which changes its key). A flow call's is kept by its node.
  const [groupFolds, setGroupFolds] = createStore<Record<number, boolean>>({})
  const [callFolds, setCallFolds] = createStore<Record<number, boolean>>({})
  // Every iteration that has been the latest, which is open by default. When a newer iteration starts, the one before
  // stays open, with focus inside. Kept as the first iteration is worked out, not set by an effect after it: an effect
  // runs after the render, which would already have folded the iteration and dropped its focus.
  const wasFirst = new Set<string>()
  const firstGroup = createMemo(() => {
    const first = rows().find((r) => r.type === "item" && r.item.kind === "group")
    const key = first?.type === "item" ? first.item.key : undefined
    if (key) wasFirst.add(key)
    return key
  })
  const isOpen = (key: string): boolean => {
    const it = byKey().get(key)
    if (!it || it.kind === "node") return false
    if (it.kind === "call") return callFolds[it.node!.seq] ?? false
    const fold = it.seqs.map((seq) => groupFolds[seq]).find((f) => f !== undefined)
    return fold ?? (key === firstGroup() || wasFirst.has(key))
  }
  const setOpen = (it: TreeItem, open: boolean) => {
    if (it.kind === "call") setCallFolds(it.node!.seq, open)
    else setGroupFolds(Object.fromEntries(it.seqs.map((seq) => [seq, open])))
  }
  /** The ids of what describes each row: the dividers just before it. */
  const describedBy = createMemo(() => {
    const by = new Map<string, string>()
    let pending: string[] = []
    for (const r of rows()) {
      if (r.type === "divider") pending.push(`${uid}-d${r.divider.seq}`)
      else if (pending.length) {
        by.set(r.item.key, pending.join(" "))
        pending = []
      }
    }
    return by
  })
  /** The treeitems on show, in order, each with the item it's under. */
  const items = createMemo(() => {
    const out: Visible[] = []
    const walk = (it: TreeItem, parent?: string) => {
      out.push({ key: it.key, parent })
      if (isOpen(it.key)) for (const child of it.children) walk(child, it.key)
    }
    for (const r of rows()) if (r.type === "item") walk(r.item)
    return out
  })
  const [focused, setFocused] = createSignal<string>()
  /** The treeitem with tabindex 0: the focused one while it's on show, else the first. */
  const current = createMemo(() => {
    const f = focused()
    return f && items().some((i) => i.key === f) ? f : items()[0]?.key
  })
  const elements = new Map<string, HTMLElement>()
  const focus = (key: string) => {
    setFocused(key)
    elements.get(key)?.focus()
  }
  /** Opens or folds an item; folding it over the focused item moves focus to it. */
  function toggle(key: string) {
    const it = byKey().get(key)
    if (!it || it.kind === "node") return
    const open = isOpen(key)
    if (open) {
      const inside = (k: string | undefined): boolean => {
        const at = items().find((i) => i.key === k)
        return !!at?.parent && (at.parent === key || inside(at.parent))
      }
      if (inside(focused())) focus(key)
    }
    setOpen(it, !open)
  }
  /** Keeps a treeitem's element, for moving focus to it. */
  const keep = (key: string) => (el: HTMLElement) => {
    elements.set(key, el)
    onCleanup(() => elements.delete(key))
  }
  props.api?.({
    // A node's own item while it's on show, else the outermost folded item it's in.
    focusNode(seq) {
      const path = pathTo(rows(), seq)
      if (path === null) return
      const closed = path.find((key) => !isOpen(key))
      focus(closed ?? `n:${seq}`)
    },
    // Opens every item a node is in, so its row shows; false when this tree doesn't show it at all.
    reveal(seq) {
      const path = pathTo(rows(), seq)
      if (path === null) return false
      for (const key of path) if (!isOpen(key)) setOpen(byKey().get(key)!, true)
      return true
    },
  })

  function onKey(e: KeyboardEvent) {
    const key = (e.target as HTMLElement).closest<HTMLElement>("[data-key]")?.dataset.key
    const list = items()
    const i = list.findIndex((x) => x.key === key)
    if (!key || i < 0) return
    const it = byKey().get(key)!
    const folds = it.kind !== "node"
    let to: string | undefined
    if (e.key === "ArrowDown") to = list[i + 1]?.key
    else if (e.key === "ArrowUp") to = list[i - 1]?.key
    else if (e.key === "Home") to = list[0]?.key
    else if (e.key === "End") to = list[list.length - 1]?.key
    else if (e.key === "ArrowRight" && folds) {
      if (!isOpen(key)) toggle(key)
      else to = list[i + 1]?.parent === key ? list[i + 1]!.key : undefined
    } else if (e.key === "ArrowLeft") {
      if (folds && isOpen(key)) toggle(key)
      else to = list[i]!.parent
    } else if ((e.key === "Enter" || e.key === " ") && it.kind === "group") toggle(key)
    else if (e.key === "Enter" || e.key === " ") {
      const row = elements.get(key)
      if (it.node && row) props.onSelect(it.node, row)
    } else return
    e.preventDefault()
    if (to) focus(to)
  }

  /** One item at `level`: a node, a flow call (a node with its nodes under it), or an iteration. Read through `p`,
   *  as a refetch builds the items anew; its key is its own. */
  const ItemView = (p: { item: TreeItem; level: number; describedBy?: string }): JSX.Element => {
    const key = p.item.key
    const error = `${uid}-e${key}`
    const node = () => p.item.node
    const failed = () => (node()?.status === "failed" && node()!.error) || undefined
    const count = () => `${p.item.children.length} ${p.item.noun}${p.item.children.length === 1 ? "" : "s"}`
    const status = () => (
      <span class={STATUS_TEXT[p.item.status.status] ?? MUTED}>{nodeStatus(p.item.status)}</span>
    )
    const name = () => (
      <span
        class={`font-mono wrap-anywhere ${isBoundary(node()?.node_id ?? "") ? MUTED : ""}`}
        title={node() && p.item.name !== node()!.node_id ? node()!.node_id : undefined}
      >
        {p.item.name}
      </span>
    )
    // By key, so a refetch updates each child in place and focus stays where it was.
    const children = () => (
      <Show when={isOpen(key) && p.item.children.length}>
        <ul role="group" class="ml-4 border-l border-neutral-200 pl-2 dark:border-neutral-800">
          <For each={p.item.children.map((c) => c.key)}>
            {(child) => (
              <Show when={byKey().get(child)}>{(it) => <ItemView item={it()} level={p.level + 1} />}</Show>
            )}
          </For>
        </ul>
      </Show>
    )
    if (p.item.kind === "group")
      return (
        <li
          role="treeitem"
          aria-level={p.level}
          aria-expanded={isOpen(key)}
          aria-label={`iteration ${p.item.name} ${nodeStatus(p.item.status)}`}
          aria-describedby={p.describedBy}
          data-key={key}
          tabindex={current() === key ? 0 : -1}
          ref={keep(key)}
          onFocus={() => setFocused(key)}
          onClick={(e) => {
            // A click on an item inside the open iteration isn't a click on the iteration.
            if ((e.target as HTMLElement).closest('[role="treeitem"]') !== e.currentTarget) return
            toggle(key)
          }}
          class={`rounded ${RING}`}
        >
          <div class="flex cursor-default items-center gap-1.5 px-2 py-1 select-none">
            <span aria-hidden="true" class={`w-3 text-xs ${MUTED}`}>
              {isOpen(key) ? "▾" : "▸"}
            </span>
            <span class="font-mono">{p.item.name}</span>
            {status()}
            <Show when={!isOpen(key) && p.item.children.length}>
              <span class={`text-xs ${MUTED}`}>{count()}</span>
            </Show>
          </div>
          {children()}
        </li>
      )
    const call = () => p.item.kind === "call"
    const selected = () => props.selected === node()!.seq
    return (
      <li
        role="treeitem"
        aria-level={p.level}
        aria-expanded={call() ? isOpen(key) : undefined}
        aria-label={`${node()!.node_id} ${nodeStatus(p.item.status)}`}
        aria-selected={selected()}
        aria-describedby={[p.describedBy, failed() && error].filter(Boolean).join(" ") || undefined}
        data-key={key}
        tabindex={current() === key ? 0 : -1}
        ref={keep(key)}
        onFocus={() => setFocused(key)}
        onClick={(e) => {
          // A click on an item inside an open flow call isn't a click on the call; one on its chevron folds it.
          if ((e.target as HTMLElement).closest('[role="treeitem"]') !== e.currentTarget) return
          if ((e.target as HTMLElement).closest("[data-fold]")) return toggle(key)
          props.onSelect(node()!, e.currentTarget)
        }}
        class={`rounded ${RING} ${
          call()
            ? ""
            : "cursor-pointer px-2 py-1 hover:bg-neutral-100 aria-selected:bg-neutral-200/70 dark:hover:bg-neutral-900 dark:aria-selected:bg-neutral-800"
        }`}
      >
        <Show
          when={call()}
          fallback={
            <>
              {name()} {status()}
            </>
          }
        >
          <div
            class={`flex cursor-pointer flex-wrap items-baseline gap-x-1.5 rounded px-2 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-900 ${
              selected() ? "bg-neutral-200/70 dark:bg-neutral-800" : ""
            }`}
          >
            {name()}
            {status()}
            <Show when={!isOpen(key)}>
              <span class={`text-xs ${MUTED}`}>· {count()}</span>
            </Show>
            {/* Out of the tab order, and a click leaves focus where it was: the treeitem's Right and Left keys open
                and fold it. */}
            <button
              type="button"
              data-fold
              tabindex={-1}
              onMouseDown={(e) => e.preventDefault()}
              aria-label={`${isOpen(key) ? "Hide" : "Show"} the nodes of ${p.item.name}`}
              title={isOpen(key) ? "Hide its nodes" : "Show its nodes"}
              class={`-my-1 grid h-6 w-6 shrink-0 place-items-center rounded text-xs hover:bg-neutral-200 dark:hover:bg-neutral-800 ${MUTED}`}
            >
              <span aria-hidden="true">{isOpen(key) ? "▾" : "▸"}</span>
            </button>
          </div>
        </Show>
        <Show when={failed()}>
          {(text) => (
            <span id={error} class={`block text-xs wrap-anywhere text-red-700 dark:text-red-400 ${call() ? "px-2" : ""}`}>
              {text().length > ERROR_CHARS ? `${text().slice(0, ERROR_CHARS)}…` : text()}
            </span>
          )}
        </Show>
        {children()}
      </li>
    )
  }

  return (
    <ul role="tree" aria-label={props.label} onKeyDown={onKey} class="text-sm">
      <For each={keys()}>
        {(key) => (
          <Show when={rowOf().get(key)}>
            {(row) => {
              const r = row()
              if (r.type === "divider")
                return (
                  <li id={`${uid}-d${r.divider.seq}`} role="separator" class={`my-1 flex items-center gap-2 text-xs ${MUTED}`}>
                    <span aria-hidden="true" class="h-px flex-1 bg-neutral-200 dark:bg-neutral-800" />
                    {dividerText(r.divider)}
                    <span aria-hidden="true" class="h-px flex-1 bg-neutral-200 dark:bg-neutral-800" />
                  </li>
                )
              return (
                <ItemView
                  item={(row() as Extract<TreeRow, { type: "item" }>).item}
                  level={1}
                  describedBy={describedBy().get(key)}
                />
              )
            }}
          </Show>
        )}
      </For>
    </ul>
  )
}
