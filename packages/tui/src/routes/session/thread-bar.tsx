import type { Session } from "@opencorp/protocol"
import type { RGBA } from "@opentui/core"
import { createMemo, createSignal, For, Show } from "solid-js"
import { useOffice } from "../../context/office"
import { useTheme } from "../../context/theme"
import { barThreads, stateOf, THREAD_MARK, threadName, type ThreadState, useRunEnds } from "./threads"

/**
 * The bar under a chat's prompt: the threads started from the chat (`barThreads`), each its mark and its name, such as
 * `● review r1`: ● running, ? waiting, ✓ done, ✗ failed, ○ queued, ■ stopped. A finished SOP thread stays, with its
 * result, until its person dismisses it. A click opens one in the right pane.
 */
export function ThreadBar(props: { sessionID: string; onOpen?: (id: string) => void }) {
  const office = useOffice()
  const { theme } = useTheme()
  const ends = useRunEnds(office)
  const threads = createMemo(() => barThreads(office.state, props.sessionID))
  const tone = (state: ThreadState): RGBA => {
    if (state === "running") return theme.primary
    if (state === "waiting") return theme.warning
    if (state === "done") return theme.success
    if (state === "failed") return theme.error
    return theme.textMuted
  }

  return (
    <Show when={threads().length > 0}>
      <box id="session-thread-bar" flexDirection="row" flexShrink={0} paddingLeft={2} gap={2} overflow="hidden">
        {/* By id, so a row keeps its place (and a click its target) while its thread changes. */}
        <For each={threads().map((t) => t.id)}>
          {(id) => {
            const [hover, setHover] = createSignal(false)
            // Kept as last seen while its row goes.
            const thread = createMemo<Session>((last) => threads().find((t) => t.id === id) ?? last!)
            const state = createMemo(() => stateOf(thread(), ends))
            return (
              // A control, not text to copy: a click opens the thread, and never starts a selection.
              <text
                wrapMode="none"
                flexShrink={0}
                selectable={false}
                onMouseOver={() => setHover(true)}
                onMouseOut={() => setHover(false)}
                onMouseUp={() => props.onOpen?.(id)}
              >
                <span style={{ fg: tone(state()) }}>{THREAD_MARK[state()]}</span>
                <span style={{ fg: hover() ? theme.text : theme.textMuted }}> {threadName(thread(), office.state.people)}</span>
              </text>
            )
          }}
        </For>
      </box>
    </Show>
  )
}
