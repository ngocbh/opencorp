import { dismissers, inboxForm, isNotImplemented, OfficeError, sessionPeople } from "@opencorp/client"
import type { Question, Session, ThreadInbox, ThreadInboxes } from "@opencorp/protocol"
import type { RGBA, TextareaRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, Match, onCleanup, onMount, Show, Switch } from "solid-js"
import { DialogForm } from "../../component/dialog-form"
import { useSopStart } from "../../component/dialog-sop"
import { Spinner } from "../../component/spinner"
import { useTuiConfig } from "../../config"
import { useInteractivity } from "../../context/interactivity"
import { useOffice } from "../../context/office"
import { useTheme } from "../../context/theme"
import { clearFirst, useBindings, useCommandShortcut } from "../../keymap"
import { EmptyBorder } from "../../ui/border"
import { useDialog } from "../../ui/dialog"
import { DialogSelect } from "../../ui/dialog-select"
import { useToast } from "../../ui/toast"
import { errorMessage } from "../../util/error"
import { display } from "../../util/printable"
import { working } from "../../util/status"
import { personLabel } from "../../util/transcript"
import { QuestionCard } from "../chat/card"
import { HarnessCard } from "../chat/harness-card"
import { familyQuestions, harnessFamily } from "./composer/tabs"
import { PaneKeys } from "./instrument-view"
import { PermissionPrompt } from "./permission"
import { RunView } from "./run-view"
import { addressedTo, sessionOwner } from "./speakers"
import { liveThread, pauseNote, stateOf, statusOf, threadName, useRunEnds } from "./threads"

/** The pane's keys while a thread's Stop waits for a y or an n. */
const CONFIRM_PRIORITY = 4

/**
 * An SOP or ask thread in the right pane, which has no transcript: the run reader's view of its run (`RunView`); its
 * open questions and its Codex and Claude Code sessions', a card for each one the viewer answers (no "Chat about
 * this", and no Esc stop: a thread's Esc is the picker's ctrl+d) and a line for each waiting on someone else, which the
 * thread's person may answer themselves
 * (ctrl+t); while it runs, a box for its inbox of messages and, for its person alone, a form for each typed inbox
 * (ctrl+o), as its inboxes, read once as it opens, say (an ask thread has none); Stop (ctrl+s, then y), its person's or
 * the CEO's alone, and once stopped who stopped it; and once it ends its result, which its person, the CEO, or one of
 * the people of the chat it was started from, dismisses (ctrl+r). The palette starts an SOP thread from it, which opens
 * with `onOpen`. Moving or taking back a message isn't offered: a thread keeps no transcript of them. The header and
 * footer are the instrument pane's.
 */
export function ThreadPane(props: {
  sessionID: string
  /** Its employee's colour, the box's. */
  color: RGBA
  focused: boolean
  /** Called with whether it takes typing now: its message box, or a card the viewer answers. */
  onTyping?: (typing: boolean) => void
  /** Opens a thread started from it in the pane. */
  onOpen?: (id: string) => void
}) {
  const office = useOffice()
  const { theme } = useTheme()
  const toast = useToast()
  const dialog = useDialog()
  const startSop = useSopStart()
  const tuiConfig = useTuiConfig()
  const interactive = useInteractivity()
  const ends = useRunEnds(office)
  const stopKey = useCommandShortcut("thread.stop")
  const takeKey = useCommandShortcut("thread.take")
  const dismissKey = useCommandShortcut("thread.dismiss")
  const sendKey = useCommandShortcut("thread.send")

  const thread = createMemo<Session | undefined>(
    (last) => office.state.sessions.find((s) => s.id === props.sessionID) ?? last,
  )
  // Its open questions and their changes come with its sync, as a chat's do.
  onMount(() => void office.syncSession(props.sessionID).catch(() => {}))

  const people = () => office.state.people
  const name = () => {
    const t = thread()
    return t ? threadName(t, people()) : "the thread"
  }
  const runId = () => thread()?.run_ids?.at(-1)
  const approver = createMemo(() => sessionOwner(thread(), office.state.ceo))
  const me = createMemo(() => office.person ?? approver())
  // The frame opens only a thread the state holds; until then it reads as ended.
  const state = createMemo(() => {
    const t = thread()
    return t ? stateOf(t, ends) : "ended"
  })
  const live = createMemo(() => liveThread(state()))
  const questions = createMemo(() => familyQuestions(office.state, props.sessionID))
  const card = createMemo(() => questions().find((q) => addressedTo(q, me())))
  const elsewhere = createMemo(() => questions().filter((q) => !addressedTo(q, me())))
  // The thread's person answers a question waiting on someone else themselves: the office hands it to them.
  const takeable = createMemo(() => (me() !== undefined && me() === approver() ? elsewhere()[0] : undefined))
  const result = createMemo(() => {
    const t = thread()
    return !live() && t?.kind === "sop" ? (t.result ?? null) : null
  })
  // Its people dismiss it, and those of the chat it was started from.
  const starter = createMemo(() => {
    const from = thread()?.started_from?.session_id
    return from ? office.state.sessions.find((s) => s.id === from) : undefined
  })
  const dismissable = createMemo(() => {
    const t = thread()
    if (!t || result() === null || t.result_dismissed_at) return false
    return me() !== undefined && dismissers(t, office.state.ceo, starter()).includes(me()!)
  })
  // An SOP thread's inboxes never change, so they are read once: undefined until then, null when they can't be.
  const [inboxes, setInboxes] = createSignal<ThreadInboxes | null>()
  onMount(() => {
    if (thread()?.kind !== "sop") return
    office.client.sessions.inboxes(props.sessionID).then(setInboxes, () => setInboxes(null))
  })
  // A live SOP thread takes what its inboxes do; with them unread, the office says whether it takes a message.
  const takes = createMemo(() => thread()?.kind === "sop" && live() && state() !== "queued" && card() === undefined)
  const box = createMemo(() => {
    const read = inboxes()
    return takes() && read !== undefined && (read === null || read.message !== null)
  })
  createEffect(() => props.onTyping?.(box() || card() !== undefined))
  // Its typed inboxes take values from its person alone: one often decides something.
  const typed = createMemo(() =>
    takes() && me() !== undefined && me() === approver()
      ? (inboxes()?.inboxes ?? []).filter((inbox) => inbox.takes === "value" && inbox.items !== null)
      : [],
  )

  // Only its people stop a thread, its person and the CEO: the office refuses anyone else.
  const stoppable = createMemo(() => {
    const t = thread()
    return !!t && live() && me() !== undefined && sessionPeople(t, office.state.ceo).includes(me()!)
  })
  const [confirming, setConfirming] = createSignal(false)
  createEffect(() => {
    if (!stoppable()) setConfirming(false)
  })
  const fail = (title: string) => (error: unknown) => toast.show({ title, message: errorMessage(error), variant: "error" })
  function stop() {
    setConfirming(false)
    // Its header says once it has stopped.
    office.client.sessions.end(props.sessionID).catch(fail("Stopping failed"))
  }
  function take() {
    const q = takeable()
    if (!q) return
    office.client.questions
      .take(q.id)
      .then((taken) => office.putQuestion(taken))
      .catch(fail("Taking the question failed"))
  }
  function dismiss() {
    if (!dismissable()) return
    office.client.sessions
      .dismissResult(props.sessionID)
      .then((dismissed) => office.putSessions([dismissed]))
      .catch(fail("Dismissing the result failed"))
  }
  /** Opens the form of typed inbox `inbox`, whose value goes to it once it fits; why the office refuses it shows in
   *  the form. */
  function fill(inbox: ThreadInbox) {
    const form = inboxForm(inbox)
    dialog.replace(() => (
      <DialogForm
        title={`Send to ${inbox.name}`}
        intro={`${name()} reads it in its own time.`}
        fields={form.fields}
        action="send"
        onSubmit={async (filled) => {
          await office.client.sessions.prompt(props.sessionID, { inbox: inbox.name, value: form.item(filled) })
          dialog.clear()
        }}
      />
    ))
  }
  /** A typed inbox's form; with several, a dialog picks which first. */
  function send() {
    const each = typed()
    if (each.length === 1) return fill(each[0]!)
    if (each.length === 0) return
    dialog.replace(() => (
      <DialogSelect
        title={`Send to an inbox of ${name()}`}
        options={each.map((inbox) => ({ title: display(inbox.name), value: inbox }))}
        onSelect={(option) => fill(option.value)}
      />
    ))
  }

  useBindings(() => ({
    enabled: !confirming(),
    commands: [
      {
        name: "thread.stop",
        title: "Stop the thread",
        category: "Thread",
        enabled: stoppable(),
        run: () => void setConfirming(true),
      },
      {
        name: "thread.take",
        title: "Answer it myself",
        category: "Thread",
        enabled: takeable() !== undefined,
        run: take,
      },
      {
        name: "thread.dismiss",
        title: "Dismiss the thread's result",
        category: "Thread",
        enabled: dismissable(),
        run: dismiss,
      },
      {
        name: "thread.send",
        title: `Send a value to ${name()}`,
        category: "Thread",
        // Only while the pane has the keys: the chat's cards take ctrl+o too.
        enabled: props.focused && typed().length > 0,
        run: send,
      },
      {
        namespace: "palette",
        name: "thread.sop",
        title: `Start an SOP thread from ${name()}`,
        category: "Thread",
        // From its run; the office says who may.
        enabled: thread()?.kind === "sop" && live() && runId() !== undefined,
        run: () => void startSop({ session: props.sessionID, onStarted: (started) => props.onOpen?.(started.id) }),
      },
    ],
    bindings: tuiConfig.keybinds.gather("thread", ["thread.stop", "thread.take", "thread.dismiss", "thread.send"]),
  }))
  useBindings(() => ({
    enabled: confirming(),
    priority: CONFIRM_PRIORITY,
    bindings: [
      { key: "y", desc: "Stop the thread", group: "Thread", cmd: () => stop() },
      ...["n", "escape", "return"].map((key) => ({
        key,
        desc: "Keep the thread running",
        group: "Thread",
        cmd: () => void setConfirming(false),
      })),
    ],
  }))

  const asked = createMemo(() => {
    const id = thread()?.question_id
    return id ? office.state.questions[id] : undefined
  })

  return (
    <box flexGrow={1} minWidth={0} minHeight={0}>
      <box flexDirection="row" flexShrink={0} paddingLeft={1} paddingRight={1} gap={1} overflow="hidden">
        <Show when={working(thread()?.status)}>
          <box flexShrink={0}>
            <Spinner color={props.color} />
          </box>
        </Show>
        <text fg={theme.text} wrapMode="none" flexShrink={1} minWidth={0}>
          <span style={{ fg: props.color }}>
            <b>@{display(thread()?.person ?? "")}</b>
          </span>
          <span style={{ fg: theme.textMuted }}> · </span>
          {thread()?.kind === "ask" ? "ask thread" : name()}
        </text>
        <text fg={state() === "waiting" ? theme.warning : theme.textMuted} wrapMode="none" flexShrink={0}>
          · {thread() ? statusOf(thread()!, me(), ends) : ""}
        </text>
      </box>
      {/* Under a card the run takes what the card leaves, and keeps a few rows, as a chat's transcript does. */}
      <scrollbox
        flexGrow={1}
        flexBasis={card() ? 0 : "auto"}
        minHeight={card() ? 3 : 0}
        paddingLeft={1}
        paddingRight={1}
        stickyScroll
        stickyStart="bottom"
        scrollbarOptions={{ visible: false }}
      >
        <Show when={asked()}>
          {(q) => (
            <text fg={theme.textMuted} wrapMode="word">
              {`Answers ${personLabel(people(), q().asker)}'s question: ${display(q().title ?? q().question)}`}
            </text>
          )}
        </Show>
        <Show
          when={runId()}
          fallback={
            <text fg={theme.textMuted} wrapMode="word">
              {state() === "queued"
                ? `Queued: it starts once one of @${display(thread()?.person ?? "")}'s threads ends.`
                : "It has no run."}
            </text>
          }
        >
          {(id) => <RunView runId={id()} color={props.color} />}
        </Show>
        <Show when={result()}>
          {(text) => (
            <box paddingTop={1} flexShrink={0}>
              <text fg={theme.text}>
                <b>Result</b>
                <Show when={thread()?.result_dismissed_at}>
                  <span style={{ fg: theme.textMuted }}> · dismissed</span>
                </Show>
              </text>
              <text fg={theme.text} wrapMode="word">
                {display(text())}
              </text>
            </box>
          )}
        </Show>
      </scrollbox>
      <Show when={thread() && pauseNote(office.state, thread()!)}>
        {(note) => (
          <text fg={theme.warning} wrapMode="word" flexShrink={0} paddingLeft={1}>
            {note()}
          </text>
        )}
      </Show>
      <For each={elsewhere()}>
        {(q) => <WaitingLine question={q} take={q.id === takeable()?.id ? takeKey() : undefined} onTake={take} />}
      </For>
      {/* Keyed by id, as the chat's card is: a newer copy of its question (a reconnect re-reads it) keeps the card, and
          what was selected or typed on it. */}
      <Show when={card()?.id} keyed>
        {(id) => {
          // A card's source never changes, so the choice is made once.
          const source = card()?.source
          return (
            // A card may shrink to what the pane leaves it: its body scrolls in what remains.
            <box flexShrink={1} minHeight={0}>
              <Switch fallback={<QuestionCard question={office.state.questions[id]} stoppable={false} />}>
                <Match when={source === "approval"}>
                  <PermissionPrompt question={office.state.questions[id]} stoppable={false} />
                </Match>
                <Match when={source === "harness" && office.state.questions[id]}>
                  {(q) => (
                    <HarnessCard
                      question={q()}
                      asker={harnessFamily(office.state, props.sessionID).find((e) => e.sessionID === q().session_id)?.name}
                      active
                      waiting={false}
                      focusLabel={null}
                    />
                  )}
                </Match>
              </Switch>
            </box>
          )
        }}
      </Show>
      <Show when={box()}>
        <ThreadInput sessionID={props.sessionID} name={name()} focused={props.focused && interactive()} />
      </Show>
      <box flexDirection="row" flexShrink={0} paddingLeft={1} paddingRight={1} gap={2} overflow="hidden">
        <Show
          when={!confirming()}
          fallback={
            <text fg={theme.warning} wrapMode="none">
              Stop {name()}? y/N
            </text>
          }
        >
          <Show when={stoppable() && stopKey()}>
            <text fg={theme.text} wrapMode="none" flexShrink={0} selectable={false} onMouseUp={() => setConfirming(true)}>
              {stopKey()}
              <span style={{ fg: theme.textMuted }}> stop</span>
            </text>
          </Show>
          <Show when={dismissable() && dismissKey()}>
            <text fg={theme.text} wrapMode="none" flexShrink={0} selectable={false} onMouseUp={dismiss}>
              {dismissKey()}
              <span style={{ fg: theme.textMuted }}> dismiss</span>
            </text>
          </Show>
          <Show when={typed().length > 0 && sendKey()}>
            <text fg={theme.text} wrapMode="none" flexShrink={0} selectable={false} onMouseUp={send}>
              {sendKey()}
              <span style={{ fg: theme.textMuted }}>
                {" "}
                send to {display(typed().map((inbox) => inbox.name).join(", "))}
              </span>
            </text>
          </Show>
        </Show>
      </box>
      <box flexDirection="row" flexShrink={0} paddingLeft={1} paddingRight={1} gap={1} overflow="hidden">
        <PaneKeys focused={props.focused} dismissable={!box() && card() === undefined} />
      </box>
    </box>
  )
}

/** A question of the thread waiting on someone else: who asks what, whom it waits on, and, when the viewer may answer
 *  it themselves, the key that does (`take`); a click on that does too. */
function WaitingLine(props: { question: Question; take?: string; onTake: () => void }) {
  const office = useOffice()
  const { theme } = useTheme()
  const title = () => {
    const q = props.question
    if (q.source === "approval") return display(q.title ?? "Permission required")
    return `${personLabel(office.state.people, q.asker)} asks: ${display(q.title ?? q.question)}`
  }
  return (
    <box paddingLeft={1} paddingRight={1} flexShrink={0}>
      <text fg={theme.textMuted} wrapMode="word">
        {`${title()} · waiting on @${display(props.question.addressee)}`}
      </text>
      <Show when={props.take}>
        {(key) => (
          <text fg={theme.text} wrapMode="none" selectable={false} onMouseUp={() => props.onTake()}>
            {key()}
            <span style={{ fg: theme.textMuted }}> answer it myself</span>
          </text>
        )}
      </Show>
    </box>
  )
}

/**
 * The thread's box for its inbox of messages, as a side chat's: Enter sends what it holds, signed by the viewer, which
 * the flow reads in its own time; Ctrl+C or Esc clears it. It focuses itself whenever the pane has the keys. A refusal
 * leaves what was typed in it, and a toast says why: that the flow has no inbox of messages, when its inboxes couldn't
 * be read to say so first.
 */
function ThreadInput(props: { sessionID: string; name: string; focused: boolean }) {
  const office = useOffice()
  const { theme } = useTheme()
  const toast = useToast()
  const tuiConfig = useTuiConfig()
  let textarea: TextareaRenderable | undefined
  // A second Enter while a message is out sends nothing; the text stays until the office takes it.
  let sending = false

  createEffect(() => {
    if (props.focused && textarea && !textarea.isDestroyed) textarea.focus()
  })
  onCleanup(() => textarea?.blur())

  function submit() {
    const text = textarea?.plainText.trim() ?? ""
    if (!text || sending) return
    sending = true
    office.client.sessions
      .prompt(props.sessionID, { text })
      .then(() => {
        if (textarea && !textarea.isDestroyed && textarea.plainText.trim() === text) textarea.setText("")
      })
      .catch((error) => {
        // The text stays in the box.
        if (error instanceof OfficeError && error.code === "no_inbox") {
          const message = `${props.name} takes no messages: its flow has no inbox of them`
          return toast.show({ message, variant: "warning" })
        }
        if (isNotImplemented(error)) return toast.show({ message: "Messages to threads are not available yet", variant: "warning" })
        toast.show({ title: "Failed to send the message", message: errorMessage(error), variant: "error" })
      })
      .finally(() => (sending = false))
  }

  /** Empties the box; false when it is empty or its text is on its way to the office. */
  function clearBox() {
    if (sending || !textarea || textarea.isDestroyed || !textarea.plainText) return false
    textarea.setText("")
    return true
  }

  useBindings(() => ({
    enabled: props.focused,
    bindings: [
      ...clearFirst(tuiConfig.keybinds.get("prompt.clear"), clearBox),
      { key: "return", desc: "Send to the thread", group: "Thread", cmd: () => submit() },
    ],
  }))

  return (
    <box flexShrink={0} paddingLeft={1} paddingRight={1}>
      <box
        border={["left"]}
        borderColor={props.focused ? theme.primary : theme.border}
        customBorderChars={{ ...EmptyBorder, vertical: "┃" }}
        backgroundColor={theme.backgroundElement}
        paddingLeft={1}
        paddingRight={1}
      >
        <textarea
          ref={(val: TextareaRenderable) => {
            textarea = val
            if (props.focused) queueMicrotask(() => !val.isDestroyed && val.focus())
          }}
          placeholder={`Message ${props.name}`}
          placeholderColor={theme.textMuted}
          minHeight={1}
          maxHeight={4}
          textColor={theme.text}
          focusedTextColor={theme.text}
          cursorColor={theme.primary}
          cursorStyle={tuiConfig.cursor}
        />
      </box>
    </box>
  )
}
