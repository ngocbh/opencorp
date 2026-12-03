import { createMemo, For, Show, createEffect, onMount, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { TextAttributes, ScrollBoxRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { useOffice } from "../../../context/office"
import { selectedForeground, useTheme } from "../../../context/theme"
import { escFence } from "@opencorp/client"
import { useBindings, useCommandShortcut } from "../../../keymap"
import { useTuiConfig } from "../../../config"
import { useToast } from "../../../ui/toast"
import { errorMessage } from "../../../util/error"
import { display } from "../../../util/printable"
import { interruptible } from "../../../util/status"
import { useComposerTab } from "./context"
import { filterMemory, HARNESS_TITLE, harnessFamily, type ChildState } from "./tabs"
import { sessionOwner } from "../speakers"
import { liveThread, pauseNote, pickerThreads, stateOf, statusOf, threadName, useRunEnds } from "../threads"

/** A row of the tab: one of the chat's Codex or Claude Code sessions, or a thread started from it. `title` names it,
 *  `status` says how it stands and `note` why it waits, when it is paused; `running` marks a session whose turn ctrl+d
 *  interrupts (a Codex or Claude Code session's running turn, or an SOP thread at work), and `live` one the tab lists
 *  before ctrl+a. */
interface SessionEntry {
  sessionID: string
  prefix: string
  title: string
  status: string
  note: string | null
  running: boolean
  live: boolean
  current: boolean
}

const STATUS: Record<ChildState, string> = { running: "Running", idle: "Idle", ended: "Ended" }

/** `text` with its first letter capitalized, as the tab's statuses are. */
const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

const useFilter = filterMemory()

/** The picker's Sessions tab: the chat's Codex and Claude Code sessions, each its child session, then its employee's
 *  SOP and ask threads and the threads started from it (`pickerThreads`), with how each stands. Enter or a click opens one in the right pane and closes the picker, as
 *  the upstream TUI's Terminals tab opens a terminal. ctrl+d is Esc on a Codex or Claude Code session's running turn, or
 *  on an SOP thread at work, whose steer inboxes the office interrupts; an ask thread has none, so it takes no Esc. */
export function SessionsTab(props: { sessionID: string; visibleID?: string; onOpen: (id: string) => void }) {
  const renderer = useRenderer()
  const office = useOffice()
  const { theme } = useTheme()
  const composer = useComposerTab()
  const tuiConfig = useTuiConfig()
  const toast = useToast()
  const interruptKey = useCommandShortcut("composer.subagent.interrupt")
  const toggleKey = useCommandShortcut("composer.subagent.toggle-activity")

  const [store, setStore] = createStore({ selected: 0 })
  const [filter, setFilter] = useFilter(renderer)

  const ends = useRunEnds(office)
  // The chat the threads were started from: a child's picker lists its chat's.
  const chat = createMemo(() => office.state.sessions.find((s) => s.id === props.sessionID)?.instrument_of ?? props.sessionID)
  const entries = createMemo<SessionEntry[]>(() => {
    const current = (id: string) => id === props.sessionID || id === props.visibleID
    const harness = harnessFamily(office.state, props.sessionID).map(
      (entry): SessionEntry => ({
        sessionID: entry.sessionID,
        prefix: entry.prefix,
        title: `${HARNESS_TITLE[entry.harness]}: ${display(entry.name)}`,
        status: STATUS[entry.state],
        note: null,
        running: entry.state === "running",
        // Active is live, running or idle: a harness session stays open for messages between turns, where the
        // upstream TUI's subagent is done once idle.
        live: entry.state !== "ended",
        current: current(entry.sessionID),
      }),
    )
    const threads = pickerThreads(office.state, chat()).map((thread): SessionEntry => {
      const me = office.person ?? sessionOwner(thread, office.state.ceo)
      return {
        sessionID: thread.id,
        prefix: "",
        title: thread.kind === "ask" ? `Ask: @${display(thread.person)}` : `SOP: ${threadName(thread, office.state.people)}`,
        status: capitalized(statusOf(thread, me, ends)),
        note: pauseNote(office.state, thread),
        running: thread.kind === "sop" && interruptible(thread.status),
        live: liveThread(stateOf(thread, ends)),
        current: current(thread.id),
      }
    })
    // The session you're in, or the one the pane shows, always shows, so a child's picker has its own row.
    return [...harness, ...threads].filter((entry) => entry.current || filter().active === entry.live)
  })

  /** Opens `entry` in the right pane, closing the picker first; the session you're in is open already. */
  function open(entry: SessionEntry | undefined) {
    if (!entry || entry.sessionID === props.sessionID) return
    composer.close()
    props.onOpen(entry.sessionID)
  }

  let selectedSessionID = ""
  let wasActive = false
  let scroll: ScrollBoxRenderable | undefined

  const selectedEntry = createMemo(() => entries()[store.selected])

  createEffect(() => {
    const active = composer.active("subagents")
    if (!active) {
      if (wasActive) {
        selectedSessionID = ""
        setStore("selected", 0)
      }
      wasActive = false
      return
    }
    const list = entries()
    if (selectedSessionID !== props.sessionID && list.length > 0) {
      const currentIdx = list.findIndex((e) => e.current)
      const next = currentIdx >= 0 ? currentIdx : 0
      selectedSessionID = props.sessionID
      setStore("selected", next)
      const scrollCurrentIntoView = () => scrollToIndex(next, true)
      scrollCurrentIntoView()
      // The remounted scrollbox finishes layout on the next frame and resets its scroll position.
      renderer.requestAnimationFrame(() => renderer.requestAnimationFrame(scrollCurrentIntoView))
    }
    wasActive = true
    if (store.selected >= list.length) moveTo(Math.max(0, list.length - 1))
  })

  function moveTo(next: number, center = false) {
    setStore("selected", next)
    scrollToIndex(next, center)
  }

  function scrollToIndex(index: number, center: boolean) {
    if (!scroll) return
    if (center) {
      scroll.scrollTo(Math.max(0, index - Math.floor(scroll.viewport.height / 2)))
      return
    }
    if (index >= scroll.scrollTop + scroll.viewport.height) {
      scroll.scrollTo(index - scroll.viewport.height + 1)
    }
    if (index < scroll.scrollTop) {
      scroll.scrollTo(index)
      if (index === 0) scroll.scrollTo(0)
    }
  }

  onMount(() => {
    const cleanup = composer.register({
      id: "subagents",
      label: "Sessions",
      hints: () => {
        const entry = selectedEntry()
        return [
          ...(entry?.running ? [{ label: "interrupt", shortcut: interruptKey() }] : []),
          { label: `show ${filter().active ? "inactive" : "active"}`, shortcut: toggleKey() },
        ]
      },
    })
    onCleanup(cleanup)
  })

  useBindings(() => ({
    mode: "composer",
    enabled: composer.active("subagents"),
    priority: 1,
    commands: [
      {
        name: "composer.subagent.up",
        title: "Previous session",
        category: "Composer",
        run() {
          if (store.selected === 0) {
            composer.close()
            return
          }
          moveTo(store.selected - 1, true)
        },
      },
      {
        name: "composer.subagent.down",
        title: "Next session",
        category: "Composer",
        run() {
          const list = entries()
          if (list.length === 0) return
          moveTo((store.selected + 1) % list.length, true)
        },
      },
      {
        name: "composer.subagent.select",
        title: "Open the session",
        category: "Composer",
        run() {
          open(entries()[store.selected])
        },
      },
      {
        name: "composer.subagent.toggle-activity",
        title: "Show the live sessions, or the ended ones",
        category: "Composer",
        run() {
          setFilter((value) => ({ active: !value.active }))
          setStore("selected", 0)
          scroll?.scrollTo(0)
        },
      },
      {
        name: "composer.subagent.interrupt",
        title: "Interrupt the session",
        category: "Composer",
        run() {
          const entry = selectedEntry()
          if (!entry?.running) return
          // A thread's pane shows no transcript, so its Esc carries no fence unless the store holds its messages.
          office.client.sessions
            .interrupt(entry.sessionID, escFence(office.state.messages[entry.sessionID] ?? []))
            .catch((error) => toast.show({ message: errorMessage(error), variant: "error" }))
        },
      },
    ],
    bindings: [
      ...tuiConfig.keybinds.gather("composer.subagent", [
        "composer.subagent.up",
        "composer.subagent.down",
        "composer.subagent.select",
        "composer.subagent.interrupt",
      ]),
      { key: "ctrl+a", cmd: "composer.subagent.toggle-activity" },
    ],
  }))

  return (
    <Show when={composer.active("subagents")}>
      {/* Five rows at most, as upstream's; OpenTUI's scrollbox, 0.9's too, fills its maxHeight, so it is the rows'. */}
      <scrollbox
        scrollbarOptions={{ visible: false }}
        maxHeight={Math.min(5, Math.max(1, entries().length))}
        ref={(r: ScrollBoxRenderable) => (scroll = r)}
      >
        <Show
          when={entries().length > 0}
          fallback={<text fg={theme.textMuted}> No {filter().active ? "active" : "inactive"} sessions</text>}
        >
          <For each={entries()}>
            {(entry, index) => {
              const active = createMemo(() => index() === store.selected)
              return (
                <box
                  flexDirection="row"
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={active() ? theme.primary : entry.current ? theme.backgroundElement : undefined}
                  onMouseMove={() => setStore("selected", index())}
                  onMouseUp={() => {
                    setStore("selected", index())
                    open(entry)
                  }}
                >
                  <box flexGrow={1} minWidth={0} flexDirection="row" overflow="hidden">
                    <text
                      fg={active() ? selectedForeground(theme) : theme.text}
                      attributes={active() ? TextAttributes.BOLD : undefined}
                      wrapMode="none"
                      flexShrink={0}
                    >
                      {entry.prefix}
                      {entry.title}
                    </text>
                    <Show when={entry.note}>
                      {(note) => (
                        <text fg={active() ? selectedForeground(theme) : theme.warning} wrapMode="none" minWidth={0}>
                          {" · "}
                          {note()}
                        </text>
                      )}
                    </Show>
                  </box>
                  <text fg={active() ? selectedForeground(theme) : theme.textMuted} wrapMode="none" flexShrink={0}>
                    {" "}
                    {entry.status}
                  </text>
                </box>
              )
            }}
          </For>
        </Show>
      </scrollbox>
    </Show>
  )
}
