// Starting an SOP thread from an employee's panel, as the home screen starts one: pick one of their SOPs, the folder it
// works in and its inputs. The office checks the start, the signed-in person becomes the thread's person, and its page
// opens.
import { formFields, formValue } from "@opencorp/client"
import type { SopForm } from "@opencorp/protocol"
import { useNavigate } from "@solidjs/router"
import { createMemo, createSignal, createUniqueId, For, onCleanup, onMount, Show } from "solid-js"
import { useOffice } from "../data/office"
import { Fields } from "./fields"
import { recentFolder } from "./forms"
import { ALERT, BOX, BUTTON, FIELD, LINK, MUTED, PRIMARY, sentence, why } from "./ui"

/** "Start an SOP" for employee `handle`, which opens the form. */
export function StartSop(props: { handle: string }) {
  const [open, setOpen] = createSignal(false)
  return (
    <Show
      when={open()}
      fallback={
        <button type="button" class={BUTTON} onClick={() => setOpen(true)}>
          Start an SOP
        </button>
      }
    >
      <StartForm handle={props.handle} onCancel={() => setOpen(false)} />
    </Show>
  )
}

/** The start's form: `handle`'s SOPs this person may start, read when it opens, each with what it does; the folder,
 *  prefilled with where their newest session works; and the picked SOP's inputs. */
function StartForm(props: { handle: string; onCancel: () => void }) {
  const office = useOffice()
  const navigate = useNavigate()
  const [forms, setForms] = createSignal<SopForm[]>()
  const [failure, setFailure] = createSignal<string>()
  const [picked, setPicked] = createSignal<string>()
  const [folder, setFolder] = createSignal(recentFolder(office.state.sessions, props.handle))
  const [typed, setTyped] = createSignal<Record<string, string>>({})
  const [errors, setErrors] = createSignal<Record<string, string>>({})
  const [folderError, setFolderError] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  let disposed = false
  onCleanup(() => (disposed = true))

  async function read() {
    setFailure(undefined)
    try {
      const sops = await office.client.people.sops(props.handle)
      if (disposed) return
      setForms(sops)
      setPicked(sops[0]?.name)
    } catch (e) {
      if (!disposed) setFailure(`Couldn't read @${props.handle}'s SOPs: ${why(e)}.`)
    }
  }
  onMount(() => void read())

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
      const thread = await office.client.people.startSop(props.handle, { sop: f.name, inputs: value, cwd })
      navigate(`/threads/${thread.id}`)
    } catch (e) {
      if (!disposed) setError(`Couldn't start it: ${why(e)}.`)
    } finally {
      if (!disposed) setBusy(false)
    }
  }

  const headingId = createUniqueId()
  const sopsId = createUniqueId()
  const folderId = createUniqueId()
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
            <button type="button" class={`text-sm ${LINK}`} onClick={() => void read()}>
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
