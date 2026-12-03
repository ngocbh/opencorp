// A live SOP thread's inboxes on its page: a box to write in for each inbox of messages, which anyone signed in sends
// to, and a form for each typed inbox, which only the thread's person fills.
import { formValue, inboxForm, isMissingRoute } from "@opencorp/client"
import type { Session, ThreadInbox, ThreadInboxes } from "@opencorp/protocol"
import { createSignal, createUniqueId, For, onCleanup, onMount, Show, type ParentProps } from "solid-js"
import { useOffice } from "../data/office"
import { Fields } from "./fields"
import { textPrompt } from "./forms"
import { mayFill } from "./threads"
import { ALERT, BOX, FIELD, LINK, MUTED, Part, PRIMARY, why } from "./ui"

/** The thread's inboxes, read once from its flow: those it may be sent to by the person viewing it. */
export function Inboxes(props: { thread: Session }) {
  const office = useOffice()
  const [inboxes, setInboxes] = createSignal<ThreadInboxes>()
  /** Why they couldn't be read, and whether reading them again may help (not on an office without the route). */
  const [failure, setFailure] = createSignal<{ text: string; retry: boolean }>()
  let disposed = false
  onCleanup(() => (disposed = true))

  async function read() {
    setFailure(undefined)
    try {
      const got = await office.client.sessions.inboxes(props.thread.id)
      if (!disposed) setInboxes(got)
    } catch (e) {
      if (disposed) return
      if (isMissingRoute(e)) setFailure({ text: "This office can't send to threads yet: update and restart it", retry: false })
      else setFailure({ text: `Couldn't read its inboxes: ${why(e)}`, retry: true })
    }
  }
  onMount(() => void read())

  const mine = () => mayFill(props.thread, office.me(), office.state.company?.ceo)
  const shown = () => (inboxes()?.inboxes ?? []).filter((inbox) => inbox.takes === "text" || mine())

  return (
    <Show when={failure() || shown().length}>
      <Part title="Inboxes">
        <Show when={failure()}>
          {(f) => (
            <div class="flex flex-wrap items-center gap-2">
              <p role="alert" class={ALERT}>
                {f().text}.
              </p>
              <Show when={f().retry}>
                <button type="button" class={`text-sm ${LINK}`} onClick={() => void read()}>
                  Retry
                </button>
              </Show>
            </div>
          )}
        </Show>
        <For each={shown()}>
          {(inbox) =>
            inbox.takes === "text" ? (
              <TextInbox thread={props.thread} inbox={inbox} message={inbox.name === inboxes()!.message} inboxes={inboxes()!} />
            ) : (
              <ValueInbox thread={props.thread} inbox={inbox} />
            )
          }
        </For>
      </Part>
    </Show>
  )
}

/** One inbox's box, named by its heading. */
function Inbox(props: ParentProps<{ title: string }>) {
  const id = createUniqueId()
  return (
    <div role="group" aria-labelledby={id} class={BOX}>
      <h4 id={id} class="text-sm font-medium">
        {props.title}
      </h4>
      {props.children}
    </div>
  )
}

/** Send, and what came of the last one: "Sent." (a live region, there before it speaks) or the office's refusal. */
function Sending(props: { busy: boolean; sent: boolean; error: string | undefined; disabled?: boolean }) {
  return (
    <>
      <div class="flex items-center gap-2">
        <button type="submit" class={PRIMARY} disabled={props.busy || props.disabled}>
          {props.busy ? "Sending…" : "Send"}
        </button>
        <p role="status" class={`text-sm ${MUTED}`}>
          {props.sent ? "Sent." : ""}
        </p>
      </div>
      <Show when={props.error}>{(message) => <p role="alert" class={ALERT}>{message()}</p>}</Show>
    </>
  )
}

/** An inbox of messages: text from anyone signed in, which the office signs as theirs. The message inbox is where a
 *  message naming no inbox goes. */
function TextInbox(props: { thread: Session; inbox: ThreadInbox; message: boolean; inboxes: ThreadInboxes }) {
  const office = useOffice()
  const [text, setText] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [sent, setSent] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const fieldId = createUniqueId()
  async function send() {
    const typed = text().trim()
    if (!typed || busy()) return
    setBusy(true)
    setSent(false)
    try {
      await office.client.sessions.prompt(props.thread.id, textPrompt(props.inboxes, props.inbox.name, typed))
      setText("")
      setError(undefined)
      setSent(true)
    } catch (e) {
      setError(`Couldn't send it: ${why(e)}.`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Inbox title={props.message ? "Message" : props.inbox.name}>
      <form
        class="space-y-2"
        onSubmit={(e) => {
          e.preventDefault()
          void send()
        }}
      >
        <label for={fieldId} class={`block text-xs ${MUTED}`}>
          {props.message ? `Message to @${props.thread.person}` : `Text for ${props.inbox.name}`}
        </label>
        <textarea
          id={fieldId}
          rows={3}
          value={text()}
          readOnly={busy()}
          onInput={(e) => {
            setText(e.currentTarget.value)
            setSent(false)
          }}
          class={`${FIELD} resize-y`}
        />
        <Sending busy={busy()} sent={sent()} error={error()} disabled={!text().trim()} />
      </form>
    </Inbox>
  )
}

/** A typed inbox: a value from the thread's person, from a form of its item type. What doesn't fit is said under its
 *  field and nothing is sent; the office checks the value against the type again. */
function ValueInbox(props: { thread: Session; inbox: ThreadInbox }) {
  const office = useOffice()
  // An inbox's type is its flow's, fixed for the thread.
  const form = inboxForm(props.inbox)
  const [typed, setTyped] = createSignal<Record<string, string>>({})
  const [errors, setErrors] = createSignal<Record<string, string>>({})
  const [busy, setBusy] = createSignal(false)
  const [sent, setSent] = createSignal(false)
  const [error, setError] = createSignal<string>()
  function input(name: string, text: string) {
    setTyped((now) => ({ ...now, [name]: text }))
    setErrors(({ [name]: _, ...rest }) => rest)
    setSent(false)
  }
  async function send() {
    if (busy()) return
    const { value, errors: wrong } = formValue(form.fields, typed())
    setErrors(wrong)
    if (Object.keys(wrong).length) return
    setBusy(true)
    setSent(false)
    try {
      await office.client.sessions.prompt(props.thread.id, { inbox: props.inbox.name, value: form.item(value) })
      setTyped({})
      setError(undefined)
      setSent(true)
    } catch (e) {
      setError(`Couldn't send it: ${why(e)}.`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Inbox title={props.inbox.name}>
      <form
        class="space-y-2"
        onSubmit={(e) => {
          e.preventDefault()
          void send()
        }}
      >
        <Fields fields={form.fields} typed={typed()} errors={errors()} onInput={input} busy={busy()} />
        <Sending busy={busy()} sent={sent()} error={error()} />
      </form>
    </Inbox>
  )
}
