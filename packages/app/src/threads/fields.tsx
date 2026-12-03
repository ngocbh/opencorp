// A form's fields as HQ draws them from the shared form model (formFields): text and JSON in a box to type in, a
// number on a line, and a choice (true or false among them) picked from a list.
import type { FormField } from "@opencorp/client"
import { createUniqueId, For, Show } from "solid-js"
import { blankChoice, placeholderOf } from "./forms"
import { ALERT, FIELD, MUTED, sentence } from "./ui"

/** The fields of a form, each with what was typed in it (`typed`, by name, changed through `onInput`) and why it
 *  doesn't fit (`errors`, by name), said under it. `busy` holds them while the form is being sent. */
export function Fields(props: {
  fields: readonly FormField[]
  typed: Readonly<Record<string, string>>
  errors: Readonly<Record<string, string>>
  onInput: (name: string, text: string) => void
  busy: boolean
}) {
  return (
    <For each={props.fields}>
      {(field) => (
        <Field
          field={field}
          text={props.typed[field.name] ?? ""}
          error={props.errors[field.name]}
          onInput={(text) => props.onInput(field.name, text)}
          busy={props.busy}
        />
      )}
    </For>
  )
}

/** One field: its label (marked when it may be left blank), its control, its description and its error. */
function Field(props: { field: FormField; text: string; error: string | undefined; onInput: (text: string) => void; busy: boolean }) {
  const id = createUniqueId()
  const f = () => props.field
  /** The ids of what describes the control: its description, then its error. */
  const describedBy = () =>
    [f().description ? `${id}-about` : "", props.error ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined
  const choices = (): [string, string][] =>
    f().kind === "boolean" ? [["true", "Yes"], ["false", "No"]] : f().choices.map((c) => [c, c])
  const input = (e: { currentTarget: { value: string } }) => props.onInput(e.currentTarget.value)
  return (
    <div class="space-y-1">
      <label for={id} class={`block text-xs ${MUTED}`}>
        {f().label}
        <Show when={!f().required}> (optional)</Show>
      </label>
      <Show
        when={f().kind === "boolean" || f().kind === "choice"}
        fallback={
          <Show
            when={f().kind === "text" || f().kind === "json"}
            fallback={
              <input
                id={id}
                type="text"
                inputmode={f().kind === "integer" ? "numeric" : "decimal"}
                autocomplete="off"
                value={props.text}
                placeholder={placeholderOf(f()) || undefined}
                readOnly={props.busy}
                aria-describedby={describedBy()}
                aria-invalid={props.error ? true : undefined}
                onInput={input}
                class={FIELD}
              />
            }
          >
            <textarea
              id={id}
              rows={f().kind === "json" ? 3 : 2}
              value={props.text}
              placeholder={placeholderOf(f()) || undefined}
              readOnly={props.busy}
              aria-describedby={describedBy()}
              aria-invalid={props.error ? true : undefined}
              onInput={input}
              class={`${FIELD} resize-y ${f().kind === "json" ? "font-mono" : ""}`}
            />
          </Show>
        }
      >
        <select
          id={id}
          disabled={props.busy}
          aria-describedby={describedBy()}
          aria-invalid={props.error ? true : undefined}
          onChange={input}
          class={FIELD}
        >
          <option value="" selected={props.text === ""}>
            {blankChoice(f())}
          </option>
          <For each={choices()}>
            {([value, label]) => (
              <option value={value} selected={props.text === value}>
                {label}
              </option>
            )}
          </For>
        </select>
      </Show>
      <Show when={f().description}>
        {(about) => (
          <p id={`${id}-about`} class={`text-xs ${MUTED}`}>
            {about()}
          </p>
        )}
      </Show>
      <Show when={props.error}>
        {(error) => (
          <p id={`${id}-error`} class={ALERT}>
            {sentence(error())}
          </p>
        )}
      </Show>
    </div>
  )
}
