import { isLoading } from "@opencorp/client"
import type { RunCallEntry, RunNode, RunNodeValue, RunNodeView } from "@opencorp/protocol"
import type { RGBA } from "@opentui/core"
import { createMemo, createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { useOffice } from "../../context/office"
import { useTheme } from "../../context/theme"
import { errorMessage } from "../../util/error"
import { display } from "../../util/printable"

/** A node attempt's mark by its status. */
const NODE_MARK: Record<RunNode["status"], string> = {
  open: "●",
  succeeded: "✓",
  routed: "↪",
  expanded: "▸",
  failed: "✗",
  restarted: "↻",
}

/** The most of a value a node's detail shows: its first lines, then its first characters. */
const VALUE_LINES = 4
const VALUE_CHARS = 400

/** A value as the detail shows it: a string as its text, anything else as compact JSON, cut to what fits a glance. */
export function valueText(value: RunNodeValue): string {
  if (value.missing) return `(${display(value.missing)})`
  const raw = typeof value.value === "string" ? value.value : JSON.stringify(value.value ?? null)
  let text = display(raw ?? "")
  const lines = text.split("\n")
  if (lines.length > VALUE_LINES) text = lines.slice(0, VALUE_LINES).join("\n") + " …"
  if (text.length > VALUE_CHARS) text = text.slice(0, VALUE_CHARS) + " …"
  return text
}

/** A model call as the detail shows it: its model, then each tool call its reply asked for with how it stands, or its
 *  finish when it asked for none. */
export function callText(call: RunCallEntry): string {
  const tools = (call.tool_calls ?? []).map((t) => `${display(t.name)} ${display(t.outcome)}`)
  const rest = tools.length > 0 ? tools.join(", ") : (call.finish ?? "failed")
  return `${display(call.model)} · ${rest}`
}

/** Reads a node attempt's view, asking again after each `RunLoading` until the office has replayed the log to it. */
async function readView(
  read: (signal: AbortSignal) => Promise<RunNodeView | { loading: true; retry_ms: number }>,
  signal: AbortSignal,
): Promise<RunNodeView> {
  for (;;) {
    const reply = await read(signal)
    if (!isLoading(reply)) return reply
    await new Promise((resolve) => setTimeout(resolve, Math.min(reply.retry_ms, 2000)))
    if (signal.aborted) throw new Error("closed")
  }
}

/**
 * The run reader's view of run `runId`, as the pane shows a thread: its node attempts oldest first, each with its mark
 * (● open, ✓ succeeded, ↪ routed, ▸ expanded, ✗ failed, ↻ restarted), its node and kind. An open attempt and the newest
 * show their detail: their inputs and outputs (`nodeView`), and an agent's model calls with their tool calls
 * (`agentCalls`). A click on an attempt shows or hides its detail. It reads again on each `run.updated` of the run.
 */
export function RunView(props: { runId: string; color: RGBA }) {
  const office = useOffice()
  const { theme } = useTheme()
  const [nodes, setNodes] = createSignal<RunNode[]>()
  const [more, setMore] = createSignal(false)
  const [error, setError] = createSignal<string>()
  // Attempts the owner opened or closed, by start seq; the rest follow the default.
  const [toggled, setToggled] = createSignal<ReadonlyMap<number, boolean>>(new Map())

  // One read at a time; an update that comes during one reads once more after it.
  let reading = false
  let again = false
  let gone = false
  async function read() {
    if (reading) return void (again = true)
    reading = true
    try {
      const page = await office.client.runs.nodes(props.runId)
      if (gone) return
      setNodes(page.nodes.toReversed())
      setMore(page.next_before !== null)
      setError(undefined)
    } catch (e) {
      if (!gone) setError(errorMessage(e))
    } finally {
      reading = false
      if (again && !gone) {
        again = false
        void read()
      }
    }
  }
  onMount(() => void read())
  onCleanup(() => (gone = true))
  onCleanup(office.on("run.updated", (e) => e.subject_id === props.runId && void read()))

  const newest = createMemo(() => nodes()?.at(-1)?.seq)
  const shown = (node: RunNode) => toggled().get(node.seq) ?? (node.status === "open" || node.seq === newest())
  const toggle = (node: RunNode) => setToggled((map) => new Map(map).set(node.seq, !shown(node)))

  return (
    <box flexShrink={0} gap={0}>
      <Show when={error()}>{(message) => <text fg={theme.error}>{message()}</text>}</Show>
      <Show when={nodes()} fallback={<text fg={theme.textMuted}>{error() ? "" : "Reading the run…"}</text>}>
        {(list) => (
          <>
            <Show when={more()}>
              <text fg={theme.textMuted}>Older nodes are in Run Logs.</text>
            </Show>
            <Show when={list().length > 0} fallback={<text fg={theme.textMuted}>No node has started yet.</text>}>
              {/* By start seq, so an attempt's row and detail stay as the run's page is read again. */}
              <For each={list().map((n) => n.seq)}>
                {(seq) => {
                  // Kept as last seen while its row goes.
                  const node = createMemo<RunNode>((last) => list().find((n) => n.seq === seq) ?? last!)
                  return (
                    <box flexShrink={0}>
                      <text wrapMode="none" selectable={false} onMouseUp={() => toggle(node())}>
                        <span style={{ fg: markColor(node(), theme, props.color) }}>{NODE_MARK[node().status]}</span>
                        <span style={{ fg: theme.text }}>
                          {" "}
                          <b>{display(node().node_id)}</b>
                        </span>
                        <span style={{ fg: theme.textMuted }}>
                          {node().kind ? ` ${display(node().kind!)}` : ""}
                          {node().handle ? ` → ${display(node().handle!)}` : ""}
                        </span>
                        <Show when={node().error}>
                          {(why) => <span style={{ fg: theme.error }}> · {display(why())}</span>}
                        </Show>
                      </text>
                      <Show when={shown(node())}>
                        <NodeDetail runId={props.runId} node={node()} />
                      </Show>
                    </box>
                  )
                }}
              </For>
            </Show>
          </>
        )}
      </Show>
    </box>
  )
}

/** A mark's colour: an open node's in the employee's, a failed one's as an error, a finished one's muted. */
function markColor(node: RunNode, theme: ReturnType<typeof useTheme>["theme"], color: RGBA) {
  if (node.status === "open") return color
  if (node.status === "failed") return theme.error
  if (node.status === "succeeded") return theme.success
  return theme.textMuted
}

/** One node attempt's detail: its inputs and outputs, then, for an agent, its model calls. Read again as it ends. A read
 *  that fails (the attempt gone, the office stopping or out of reach) says why in its place: a failed resource throws
 *  where it is read, so each is read only once it is ready. */
function NodeDetail(props: { runId: string; node: RunNode }) {
  const office = useOffice()
  const { theme } = useTheme()
  // Read again only when the attempt moves on: its end, or a status it ends with.
  const key = createMemo(() => `${props.node.seq}:${props.node.end_seq ?? ""}:${props.node.status}`)
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const [view] = createResource(key, () =>
    readView((signal) => office.client.runs.view(props.runId, props.node.seq, { signal }), controller.signal),
  )
  const agent = () => props.node.kind === "agent"
  const [calls] = createResource(
    () => (agent() ? key() : undefined),
    () => office.client.runs.calls(props.runId, props.node.node_id).then((list) => list.calls),
  )
  const values = (label: string, list: readonly RunNodeValue[] | null | undefined) => (
    <For each={list ?? []}>
      {(value) => (
        <text fg={theme.text} wrapMode="word">
          <span style={{ fg: theme.textMuted }}>
            {label} {display(value.name)}
            {value.type ? ` (${display(value.type)})` : ""}:{" "}
          </span>
          {valueText(value)}
        </text>
      )}
    </For>
  )
  return (
    <box paddingLeft={2} flexShrink={0}>
      <Show
        when={view.state === "ready" ? view() : undefined}
        fallback={
          <text fg={view.state === "errored" ? theme.error : theme.textMuted} wrapMode="word">
            {view.state === "errored" ? errorMessage(view.error) : "Reading its inputs and outputs…"}
          </text>
        }
      >
        {(v) => (
          <>
            <Show when={v().missing}>{(why) => <text fg={theme.textMuted}>in: {display(why())}</text>}</Show>
            {values("in", v().inputs)}
            {values("out", v().outputs)}
          </>
        )}
      </Show>
      <Show when={agent() && calls.state === "errored"}>
        <text fg={theme.error} wrapMode="word">
          calls: {errorMessage(calls.error)}
        </text>
      </Show>
      <Show when={agent() && calls.state === "ready" ? calls() : undefined}>
        {(list) => (
          <For each={list()}>
            {(call) => (
              <text fg={theme.text} wrapMode="word">
                <span style={{ fg: theme.textMuted }}>call {call.n}: </span>
                {callText(call)}
              </text>
            )}
          </For>
        )}
      </Show>
    </box>
  )
}
