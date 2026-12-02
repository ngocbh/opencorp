// One SOP or ask thread's page: what it is and how it stands (a paused one with its note), Stop for its person, its
// inputs, its open questions (answered here by their addressee), its result with Dismiss, and its run as Run Logs
// shows it.
import { dismissedBy, isMissingRoute, isThread, lastEsc, OfficeError, threadLabel, threadState } from "@opencorp/client"
import type { Question, Session } from "@opencorp/protocol"
import { A } from "@solidjs/router"
import { createEffect, createSignal, createUniqueId, For, on, onCleanup, onMount, Show, type ParentProps } from "solid-js"
import { recipient } from "../company/status"
import { useOffice } from "../data/office"
import { shortId } from "../runs/format"
import { RunPage } from "../runs/run"
import { answerOf, cardOf, type Card } from "./card"
import {
  endedRun,
  inputRows,
  mayDismiss,
  mayStop,
  newest,
  pausedNote,
  personOf,
  THREAD_DOT,
  threadKind,
  threadName,
} from "./threads"

const MUTED = "text-neutral-500 dark:text-neutral-400"
const RING = "outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 dark:focus-visible:ring-neutral-100"
const LINK = `rounded underline ${RING}`
const BUTTON = `rounded border border-neutral-300 px-2 py-0.5 text-sm hover:bg-neutral-100 disabled:opacity-60 dark:border-neutral-700 dark:hover:bg-neutral-900 ${RING}`
const PRIMARY = `rounded bg-neutral-900 px-3 py-0.5 text-sm text-white disabled:opacity-60 dark:bg-neutral-100 dark:text-neutral-900 ${RING}`
const FIELD = "block w-full rounded border border-neutral-300 px-2 py-1 text-sm dark:border-neutral-700 dark:bg-neutral-900"
const ALERT = "text-sm text-red-700 dark:text-red-400"

/** A failed request's message. */
const why = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** `words` as the start of a sentence: its first letter capitalised. */
const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1)

/** One part of the thread's page, named by its heading. */
function Part(props: ParentProps<{ title: string }>) {
  const id = createUniqueId()
  return (
    <section aria-labelledby={id} class="space-y-2">
      <h3 id={id} class="text-sm font-semibold">
        {props.title}
      </h3>
      {props.children}
    </section>
  )
}

/** `/threads/<id>`: an SOP or ask thread, read by its id and kept current by its session's events. */
export function ThreadPage(props: { id: string }) {
  const office = useOffice()
  /** The session as last read by its id; events bring newer copies into the office's state. */
  const [read, setRead] = createSignal<Session>()
  const [failure, setFailure] = createSignal<{ missing: boolean; message: string }>()
  let disposed = false
  onCleanup(() => (disposed = true))

  async function readThread() {
    try {
      const session = await office.client.sessions.get(props.id)
      if (disposed) return
      setRead(session)
      setFailure(undefined)
    } catch (e) {
      if (disposed) return
      const missing = e instanceof OfficeError && e.status === 404 && !isMissingRoute(e)
      setFailure({ missing, message: isMissingRoute(e) ? "This office can't show threads yet: update and restart it" : why(e) })
    }
  }
  onMount(() => void readThread())
  // Events missed while the office was away: read it again once it's back.
  createEffect(on(office.status, (now, before) => void (now === "online" && before !== undefined && before !== "online" && readThread())))

  const thread = () => newest(office.state.sessions.find((x) => x.id === props.id), read())

  return (
    <div>
      <Show when={failure() && !thread()}>
        <div class="space-y-2 p-4 text-sm">
          <Show when={failure()!.missing} fallback={<p role="alert">Couldn't read the thread: {failure()!.message}.</p>}>
            <p role="alert">There's no thread {props.id}.</p>
          </Show>
          <Show when={!failure()!.missing}>
            <button type="button" class={LINK} onClick={() => void readThread()}>
              Retry
            </button>
          </Show>
        </div>
      </Show>
      <Show when={thread()}>
        {(t) => (
          <Show when={isThread(t())} fallback={<p class="p-4 text-sm">This session isn't an SOP or ask thread.</p>}>
            <Thread thread={t()} onRead={setRead} />
          </Show>
        )}
      </Show>
    </div>
  )
}

/** The thread's header, its parts, and its run. */
function Thread(props: { thread: Session; onRead: (session: Session) => void }) {
  const office = useOffice()
  const t = () => props.thread
  const me = () => office.me()
  const ceo = () => office.state.company?.ceo
  const run = () => t().run_ids?.at(-1)
  // Once it ended, it ended as its last run did: read once.
  createEffect(() => {
    const ended = endedRun(t())
    if (ended) office.loadRunEnd(ended)
  })
  const runEnd = () => office.runEnds[endedRun(t()) ?? ""]
  const state = () => threadState(t(), runEnd())
  const label = () => threadLabel(t(), me(), runEnd())
  const paused = () => pausedNote(t(), Object.values(office.state.questions))
  const questions = () =>
    Object.values(office.state.questions)
      .filter((q) => q.session_id === t().id && q.status === "open")
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
  /** The question an ask thread answers, while it is open. */
  const answers = () => (t().question_id ? office.state.questions[t().question_id!] : undefined)
  const person = () => personOf(t(), ceo())

  return (
    <div>
      <section aria-label="Thread" class="space-y-4 border-b border-neutral-200 p-4 max-md:px-3 dark:border-neutral-800">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 class="text-lg font-semibold">{threadName(t())}</h2>
            <p class={`text-sm ${MUTED}`}>
              @{t().person} · {threadKind(t())}
              <Show when={person()}>{(p) => <> · for @{p()}</>}</Show>
            </p>
          </div>
          <Stop thread={t()} />
        </div>
        <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
          <dt class={MUTED}>Status</dt>
          <dd>
            <span class="inline-flex items-center gap-1.5" data-testid="thread-status">
              <span aria-hidden="true" class={`size-2 shrink-0 rounded-full ${THREAD_DOT[state()]}`} />
              {label()}
            </span>
            <Show when={paused()}>{(note) => <p class={`mt-1 ${MUTED}`}>Paused: {note()}</p>}</Show>
            <Show when={lastEsc(t(), me())}>{(esc) => <p class={`mt-1 ${MUTED}`}>{sentence(esc())}.</p>}</Show>
          </dd>
          <Show when={t().sop}>
            {(sop) => (
              <>
                <dt class={MUTED}>SOP</dt>
                <dd>{sop().name}</dd>
              </>
            )}
          </Show>
          <Show when={t().started_from}>
            {(from) => (
              <>
                <dt class={MUTED}>Started from</dt>
                <dd>
                  run{" "}
                  <A href={`/runs/${from().run_id}`} class={`font-mono ${LINK}`}>
                    {shortId(from().run_id)}
                  </A>
                </dd>
              </>
            )}
          </Show>
          <Show when={answers()}>
            {(q) => (
              <>
                <dt class={MUTED}>Answers</dt>
                <dd class="whitespace-pre-wrap">
                  {q().question}{" "}
                  <span class={MUTED}>
                    (asked in run{" "}
                    <A href={`/runs/${q().run_id}`} class={`font-mono ${LINK}`}>
                      {shortId(q().run_id)}
                    </A>
                    )
                  </span>
                </dd>
              </>
            )}
          </Show>
        </dl>
        <Show when={t().sop}>
          {(sop) => (
            <Part title="Inputs">
              <Show when={inputRows(sop().inputs).length} fallback={<p class={`text-sm ${MUTED}`}>None</p>}>
                <dl class="space-y-1 text-sm">
                  <For each={inputRows(sop().inputs)}>
                    {([name, text]) => (
                      <div>
                        <dt class="font-mono text-xs">{name}</dt>
                        <dd>
                          <pre class="max-h-60 overflow-auto rounded bg-neutral-100 px-2 py-1 text-xs whitespace-pre-wrap dark:bg-neutral-900">
                            {text}
                          </pre>
                        </dd>
                      </div>
                    )}
                  </For>
                </dl>
              </Show>
            </Part>
          )}
        </Show>
        <Show when={questions().length}>
          <Part title="Questions">
            <For each={questions()}>{(q) => <QuestionCard question={q} person={person()} />}</For>
          </Part>
        </Show>
        <Show when={t().result != null}>
          <Result thread={t()} onRead={props.onRead} />
        </Show>
      </section>
      <Show
        when={run()}
        fallback={
          <p class={`p-4 text-sm ${MUTED}`}>
            {t().status === "queued" ? "Its run starts once one of its employee's slots is free." : "It has no run."}
          </p>
        }
      >
        {(id) => (
          <Show keyed when={id()}>
            {(runId) => <RunPage id={runId} inThread />}
          </Show>
        )}
      </Show>
    </div>
  )
}

/** Stop, for the thread's person while it is live: it asks once more, then ends the thread. */
function Stop(props: { thread: Session }) {
  const office = useOffice()
  const [asking, setAsking] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const shown = () => mayStop(props.thread, office.me(), office.state.company?.ceo)
  async function stop() {
    setBusy(true)
    try {
      await office.client.sessions.end(props.thread.id)
      setAsking(false)
      setError(undefined)
    } catch (e) {
      setError(`Couldn't stop it: ${why(e)}.`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Show when={shown()}>
      <div class="flex flex-col items-end gap-1">
        <Show
          when={asking()}
          fallback={
            <button type="button" class={BUTTON} onClick={() => setAsking(true)}>
              Stop
            </button>
          }
        >
          <div role="group" aria-label="Stop this thread?" class="flex items-center gap-2 text-sm">
            <span>Stop this thread?</span>
            <button type="button" class={PRIMARY} disabled={busy()} onClick={() => void stop()}>
              {busy() ? "Stopping…" : "Stop thread"}
            </button>
            <button type="button" class={BUTTON} disabled={busy()} onClick={() => setAsking(false)}>
              Cancel
            </button>
          </div>
        </Show>
        <Show when={error()}>{(text) => <p role="alert" class={ALERT}>{text()}</p>}</Show>
      </div>
    </Show>
  )
}

/** An open question of the thread: its addressee answers it here when HQ can show it whole; anyone else sees who it
 *  waits on, and the thread's `person` may take it ("Answer it myself"). */
function QuestionCard(props: { question: Question; person: string | null }) {
  const office = useOffice()
  const q = () => props.question
  const card = () => cardOf(q())
  const mine = () => office.me() !== undefined && recipient(q()) === office.me()
  const mayTake = () => !mine() && office.me() !== undefined && props.person === office.me()
  const headingId = createUniqueId()
  return (
    <div role="group" aria-labelledby={headingId} class="space-y-2 rounded border border-neutral-200 p-3 dark:border-neutral-800">
      <h4 id={headingId} class="text-sm font-medium">
        {card()?.header ?? q().title ?? (q().source === "approval" ? "Approval" : "Question")}
      </h4>
      <p class="text-sm whitespace-pre-wrap">{card()?.question ?? q().question}</p>
      <Show when={q().fallback_note}>{(note) => <p class={`text-sm ${MUTED}`}>{note()}</p>}</Show>
      <Show
        when={mine()}
        fallback={
          <div class="space-y-2">
            <p class={`text-sm ${MUTED}`}>Waiting on @{q().addressee}.</p>
            <Show when={mayTake()}>
              <Take question={q()} />
            </Show>
          </div>
        }
      >
        <Show
          when={card()}
          fallback={<p class="text-sm">Answer it in the TUI, which shows the whole {q().source === "harness" ? "request" : "card"}.</p>}
        >
          {(c) => <Answer question={q()} card={c()} />}
        </Show>
      </Show>
    </div>
  )
}

/** "Answer it myself": the thread's person takes a question addressed to someone else, which then waits on them. */
function Take(props: { question: Question }) {
  const office = useOffice()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  async function take() {
    setBusy(true)
    try {
      await office.client.questions.take(props.question.id)
      setError(undefined)
    } catch (e) {
      setError(`Couldn't take it: ${why(e)}.`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <button type="button" class={BUTTON} disabled={busy()} onClick={() => void take()}>
        Answer it myself
      </button>
      <Show when={error()}>{(message) => <p role="alert" class={ALERT}>{message()}</p>}</Show>
    </>
  )
}

/** A card's options, each answering it at once, and its typed answer with Send. */
function Answer(props: { question: Question; card: Card }) {
  const office = useOffice()
  const [text, setText] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const fieldId = createUniqueId()
  async function send(given: { option?: number; text?: string }) {
    const req = answerOf(props.card, given)
    if (!req || busy()) return
    setBusy(true)
    try {
      await office.client.questions.answer(props.question.id, req)
      setError(undefined)
    } catch (e) {
      setError(`Couldn't answer: ${why(e)}.`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div class="space-y-2">
      <Show when={props.card.options.length}>
        <div role="group" aria-label="Options" class="flex flex-wrap gap-2">
          <For each={props.card.options}>
            {(option, i) => (
              <button
                type="button"
                class={BUTTON}
                disabled={busy()}
                title={option.description || undefined}
                onClick={() => void send({ option: i() })}
              >
                {option.label}
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={props.card.typed}>
        <form
          class="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void send({ text: text() })
          }}
        >
          <div class="min-w-0 flex-1">
            <label for={fieldId} class={`text-xs ${MUTED}`}>
              {props.card.options.length ? "Or type an answer" : "Your answer"}
            </label>
            <input
              id={fieldId}
              type={props.card.secret ? "password" : "text"}
              autocomplete="off"
              value={text()}
              readOnly={busy()}
              onInput={(e) => setText(e.currentTarget.value)}
              class={FIELD}
            />
          </div>
          <button type="submit" class={PRIMARY} disabled={busy() || !text().trim()}>
            Send
          </button>
        </form>
      </Show>
      <Show when={error()}>{(message) => <p role="alert" class={ALERT}>{message()}</p>}</Show>
    </div>
  )
}

/** An ended thread's result, which its person dismisses once read; a dismissed one stays here, marked so. */
function Result(props: { thread: Session; onRead: (session: Session) => void }) {
  const office = useOffice()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const dismissed = () => (props.thread.result_dismissed_at ?? null) !== null
  const mine = () => mayDismiss(props.thread, office.me(), office.state.company?.ceo, office.state.sessions)
  async function dismiss() {
    setBusy(true)
    try {
      props.onRead(await office.client.sessions.dismissResult(props.thread.id))
      setError(undefined)
    } catch (e) {
      setError(`Couldn't dismiss it: ${why(e)}.`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Part title="Result">
      <pre
        class="max-h-96 overflow-auto rounded bg-neutral-100 px-2 py-1 text-xs whitespace-pre-wrap dark:bg-neutral-900"
      >
        {props.thread.result}
      </pre>
      <Show
        when={!dismissed()}
        fallback={
          <p class={`text-sm ${MUTED}`}>
            {sentence(dismissedBy(props.thread, office.me()) ?? "dismissed")}: it no longer shows in its employee's list.
          </p>
        }
      >
        <Show when={mine()}>
          <button type="button" class={BUTTON} disabled={busy()} onClick={() => void dismiss()}>
            Dismiss
          </button>
        </Show>
      </Show>
      <Show when={error()}>{(message) => <p role="alert" class={ALERT}>{message()}</p>}</Show>
    </Part>
  )
}
