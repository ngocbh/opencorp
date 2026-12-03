// Starting an SOP thread from an employee's panel, as the home screen starts one: pick one of their SOPs, the folder it
// works in, the mode it starts in and its inputs. Only the CEO or someone up the employee's chain may; anyone else sees
// why in place of the form. The office checks the start, the signed-in person becomes the thread's person, and its
// page opens.
import { formFields, formValue, OfficeError } from "@opencorp/client"
import type { SessionMode, SopForm } from "@opencorp/protocol"
import { useNavigate } from "@solidjs/router"
import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, onMount, Show } from "solid-js"
import { useOffice } from "../data/office"
import { Fields } from "./fields"
import { recentFolder } from "./forms"
import { ALERT, BOX, BUTTON, FIELD, LINK, MUTED, PRIMARY, sentence, why } from "./ui"

/** What each mode lets the thread's agent do, in one line, in the order the form offers them. */
const MODES: Record<SessionMode, string> = {
  auto: "Runs read-only commands and workspace file changes; Auto's check judges the rest",
  default: "Runs read-only commands; asks before anything else",
  ask: "Asks before every command no rule allows",
  dontAsk: "Refuses whatever would ask: for runs with nobody to answer",
}

/** The office's refusal of this person's start of the employee's SOPs, as a sentence, when `e` is one: only the CEO or
 *  someone up the employee's chain may. */
function refusalOf(e: unknown): string | undefined {
  if (e instanceof OfficeError && e.code === "not_allowed") return `${sentence(e.message)}.`
}

/** "Start an SOP" for employee `handle`, which opens the form, once the office lists their SOPs for this person; in its
 *  place, why not when it refuses them. The list is read once, when it shows, and again only on Retry. */
export function StartSop(props: { handle: string }) {
  const office = useOffice()
  const [open, setOpen] = createSignal(false)
  const [asked, setAsked] = createSignal(false)
  const [forms, setForms] = createSignal<SopForm[]>()
  const [failure, setFailure] = createSignal<string>()
  const [refused, setRefused] = createSignal<string>()
  let disposed = false
  onCleanup(() => (disposed = true))

  // Whether this person may start them, with their forms: no button that can only fail. A read that fails otherwise
  // leaves the button, whose form says why and retries.
  async function read() {
    setFailure(undefined)
    try {
      const sops = await office.client.people.sops(props.handle)
      if (!disposed) setForms(sops)
    } catch (e) {
      if (disposed) return
      const no = refusalOf(e)
      if (no) setRefused(no)
      else setFailure(`Couldn't read @${props.handle}'s SOPs: ${why(e)}.`)
    } finally {
      if (!disposed) setAsked(true)
    }
  }
  onMount(() => void read())

  return (
    <Show when={asked()} fallback={<p class={`text-sm ${MUTED}`}>Reading…</p>}>
      <Show
        when={!refused()}
        fallback={
          <p role="note" class={`text-sm ${MUTED}`}>
            {refused()}
          </p>
        }
      >
        <Show
          when={open()}
          fallback={
            <button type="button" class={BUTTON} onClick={() => setOpen(true)}>
              Start an SOP
            </button>
          }
        >
          <StartForm
            handle={props.handle}
            forms={forms()}
            failure={failure()}
            onRetry={() => void read()}
            onCancel={() => setOpen(false)}
            onRefused={setRefused}
          />
        </Show>
      </Show>
    </Show>
  )
}

/** The start's form: `forms`, `handle`'s SOPs this person may start, each with what it does (or `failure`, why they
 *  couldn't be read, with Retry); the folder, prefilled with where their newest session works; the mode, `auto` to
 *  begin with; and the picked SOP's inputs. A refusal of this person at the start goes to `onRefused`. */
function StartForm(props: {
  handle: string
  forms: SopForm[] | undefined
  failure: string | undefined
  onRetry: () => void
  onCancel: () => void
  onRefused: (why: string) => void
}) {
  const office = useOffice()
  const navigate = useNavigate()
  const forms = () => props.forms
  const failure = () => props.failure
  const [picked, setPicked] = createSignal<string>()
  const [folder, setFolder] = createSignal(recentFolder(office.state.sessions, props.handle))
  const [typed, setTyped] = createSignal<Record<string, string>>({})
  const [errors, setErrors] = createSignal<Record<string, string>>({})
  const [folderError, setFolderError] = createSignal<string>()
  const [mode, setMode] = createSignal<SessionMode>("auto")
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  let disposed = false
  onCleanup(() => (disposed = true))
  // The first SOP to begin with, once its list is read.
  createEffect(on(forms, (list) => setPicked(list?.[0]?.name)))

  const form = () => forms()?.find((f) => f.name === picked())
  const fields = createMemo(() => {
    const f = form()
    return f ? formFields(f.inputs) : []
  })
  /** Another SOP takes other inputs: what was typed for the last one goes. */
  function pick(name: string) {
    setPicked(name)
    setTyped({})
    setErrors({})
  }
  function input(name: string, text: string) {
    setTyped((now) => ({ ...now, [name]: text }))
    setErrors(({ [name]: _, ...rest }) => rest)
  }

  async function start() {
    const f = form()
    if (!f || busy()) return
    const { value, errors: wrong } = formValue(fields(), typed())
    const cwd = folder().trim()
    // The folder is checked with the inputs, so every field that doesn't fit is said at once.
    setErrors(wrong)
    setFolderError(cwd ? undefined : "required")
    if (!cwd || Object.keys(wrong).length) return
    setBusy(true)
    try {
      const req = { sop: f.name, inputs: value, cwd, mode: mode() }
      const thread = await office.client.people.startSop(props.handle, req)
      navigate(`/threads/${thread.id}`)
    } catch (e) {
      if (disposed) return
      const refused = refusalOf(e)
      if (refused) return props.onRefused(refused)
      setError(`Couldn't start it: ${why(e)}.`)
    } finally {
      if (!disposed) setBusy(false)
    }
  }

  const headingId = createUniqueId()
  const sopsId = createUniqueId()
  const folderId = createUniqueId()
  const modeId = createUniqueId()
  return (
    <form
      aria-labelledby={headingId}
      class={`mt-2 ${BOX}`}
      onSubmit={(e) => {
        e.preventDefault()
        void start()
      }}
    >
      <h4 id={headingId} class="text-sm font-medium">
        Start an SOP
      </h4>
      <Show when={failure()}>
        {(text) => (
          <div class="flex flex-wrap items-center gap-2">
            <p role="alert" class={ALERT}>
              {text()}
            </p>
            <button type="button" class={`text-sm ${LINK}`} onClick={() => props.onRetry()}>
              Retry
            </button>
          </div>
        )}
      </Show>
      <Show when={!failure() && !forms()}>
        <p class={`text-sm ${MUTED}`}>Reading…</p>
      </Show>
      <Show when={forms()?.length === 0}>
        <p class="text-sm">None of @{props.handle}'s SOPs can start now: the company's lint says why.</p>
      </Show>
      <Show when={forms()?.length}>
        <p id={sopsId} class={`text-xs ${MUTED}`}>
          SOP
        </p>
        <div role="radiogroup" aria-labelledby={sopsId} class="space-y-1">
          <For each={forms()}>
            {(f) => {
              const aboutId = createUniqueId()
              return (
                <div>
                  <label class="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name={sopsId}
                      value={f.name}
                      checked={picked() === f.name}
                      disabled={busy()}
                      aria-describedby={f.description ? aboutId : undefined}
                      onChange={() => pick(f.name)}
                    />
                    <span class="font-mono">{f.name}</span>
                  </label>
                  <Show when={f.description}>
                    {(about) => (
                      <p id={aboutId} class={`ml-5 text-xs ${MUTED}`}>
                        {about()}
                      </p>
                    )}
                  </Show>
                </div>
              )
            }}
          </For>
        </div>
        <div class="space-y-1">
          <label for={folderId} class={`block text-xs ${MUTED}`}>
            Folder
          </label>
          <input
            id={folderId}
            type="text"
            autocomplete="off"
            value={folder()}
            placeholder="An absolute path on the office's machine"
            readOnly={busy()}
            aria-describedby={folderError() ? `${folderId}-error` : undefined}
            aria-invalid={folderError() ? true : undefined}
            onInput={(e) => {
              setFolder(e.currentTarget.value)
              setFolderError(undefined)
            }}
            class={FIELD}
          />
          <Show when={folderError()}>
            {(wrong) => (
              <p id={`${folderId}-error`} class={ALERT}>
                {sentence(wrong())}
              </p>
            )}
          </Show>
        </div>
        <div class="space-y-1">
          <label for={modeId} class={`block text-xs ${MUTED}`}>
            Mode
          </label>
          <select
            id={modeId}
            disabled={busy()}
            aria-describedby={`${modeId}-about`}
            onChange={(e) => setMode(e.currentTarget.value as SessionMode)}
            class={FIELD}
          >
            <For each={Object.keys(MODES) as SessionMode[]}>
              {(m) => (
                <option value={m} selected={mode() === m}>
                  {m}
                </option>
              )}
            </For>
          </select>
          <p id={`${modeId}-about`} class={`text-xs ${MUTED}`}>
            {MODES[mode()]}
          </p>
        </div>
        <Fields fields={fields()} typed={typed()} errors={errors()} onInput={input} busy={busy()} />
      </Show>
      <div class="flex items-center gap-2">
        <Show when={forms()?.length}>
          <button type="submit" class={PRIMARY} disabled={busy() || !form()}>
            {busy() ? "Starting…" : "Start"}
          </button>
        </Show>
        <button type="button" class={BUTTON} disabled={busy()} onClick={() => props.onCancel()}>
          Cancel
        </button>
      </div>
      <Show when={error()}>{(message) => <p role="alert" class={ALERT}>{message()}</p>}</Show>
    </form>
  )
}
