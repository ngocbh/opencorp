import { type FormField, formValue } from "@opencorp/client"
import { InputRenderable, TextAttributes } from "@opentui/core"
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useTheme } from "../context/theme"
import { useBindings } from "../keymap"
import { useDialog } from "../ui/dialog"
import { errorMessage } from "../util/error"
import { display } from "../util/printable"

/** Over the layers under a dialog, such as the thread pane's ctrl+s, which stay on while it shows. */
const FORM_PRIORITY = 1

/** What `field` takes, as its input's placeholder says it: its choices, a number, the shape of its JSON; and what a
 *  blank gives, its default, or nothing for an optional one. Empty for required text. */
export function fieldHint(field: FormField): string {
  const takes =
    field.kind === "choice"
      ? field.choices.join(" | ")
      : field.kind === "boolean"
        ? "true | false"
        : field.kind === "integer"
          ? "a whole number"
          : field.kind === "number"
            ? "a number"
            : field.kind === "json"
              ? (field.hint ?? "JSON")
              : ""
  const blank =
    field.default !== undefined
      ? `default ${typeof field.default === "string" ? field.default : JSON.stringify(field.default)}`
      : field.required
        ? ""
        : "optional"
  return [takes, blank].filter(Boolean).join(" · ")
}

/**
 * A form in a dialog, one input per field of `fields` (`formFields`): each labelled, the required ones marked `*`, with
 * its description and, as its placeholder, what it takes (`fieldHint`). Tab and Enter go to the next field and
 * shift+Tab back; Enter on the last field, or ctrl+s on any, sends. What doesn't fit (`formValue`) shows under its
 * field and sends nothing; `onSubmit` gets the value otherwise, and why it fails, an office's refusal, shows under the
 * form, what was typed kept. `onSubmit` closes the dialog when it is done.
 */
export function DialogForm(props: {
  title: string
  /** A line under the title, such as what the SOP does. */
  intro?: string | null
  fields: readonly FormField[]
  /** What sending does, as the footer names it: `start`, `send`. */
  action: string
  onSubmit: (value: Record<string, unknown>) => Promise<void>
}) {
  const dialog = useDialog()
  const { theme } = useTheme()
  const [typed, setTyped] = createStore<Record<string, string>>({})
  const [errors, setErrors] = createStore<Record<string, string | undefined>>({})
  const [failure, setFailure] = createSignal<string>()
  const [focused, setFocused] = createSignal(0)
  const [busy, setBusy] = createSignal(false)
  const inputs: InputRenderable[] = []
  // Esc can close the form while it is sent; its answer must not touch whatever is open now.
  let closed = false
  onCleanup(() => (closed = true))

  const last = () => focused() >= props.fields.length - 1
  const focus = (i: number) => {
    if (props.fields.length === 0) return
    const n = (i + props.fields.length) % props.fields.length
    setFocused(n)
    inputs[n]?.focus()
  }
  onMount(() => {
    dialog.setSize("large")
    setTimeout(() => !closed && focus(0), 1)
  })

  async function submit() {
    if (busy()) return
    const read = formValue(props.fields, { ...typed })
    setErrors(Object.fromEntries(props.fields.map((f) => [f.name, read.errors[f.name]])))
    setFailure(undefined)
    const wrong = props.fields.findIndex((f) => read.errors[f.name] !== undefined)
    if (wrong >= 0) return focus(wrong)
    setBusy(true)
    try {
      await props.onSubmit(read.value)
    } catch (error) {
      if (!closed) setFailure(errorMessage(error))
    } finally {
      if (!closed) setBusy(false)
    }
  }

  useBindings(() => ({
    priority: FORM_PRIORITY,
    bindings: [
      { key: "tab", desc: "Next field", group: "Form", cmd: () => focus(focused() + 1) },
      { key: "down", desc: "Next field", group: "Form", cmd: () => focus(focused() + 1) },
      { key: "shift+tab", desc: "Previous field", group: "Form", cmd: () => focus(focused() - 1) },
      { key: "up", desc: "Previous field", group: "Form", cmd: () => focus(focused() - 1) },
      {
        key: "return",
        desc: "Next field, or send from the last",
        group: "Form",
        cmd: () => (last() ? void submit() : focus(focused() + 1)),
      },
      { key: "ctrl+s", desc: "Send the form", group: "Form", cmd: () => void submit() },
    ],
  }))

  return (
    <box paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text attributes={TextAttributes.BOLD} fg={theme.text}>
          {display(props.title)}
        </text>
        <text fg={theme.textMuted} onMouseUp={() => dialog.clear()}>
          esc
        </text>
      </box>
      <Show when={props.intro}>
        {(intro) => (
          <text fg={theme.textMuted} wrapMode="word">
            {display(intro())}
          </text>
        )}
      </Show>
      <Show
        when={props.fields.length > 0}
        fallback={<text fg={theme.textMuted}>It takes no inputs.</text>}
      >
        <box>
          <For each={props.fields}>
            {(field, i) => (
              <box>
                <text fg={focused() === i() ? theme.text : theme.textMuted} wrapMode="word">
                  {display(field.label)}
                  <Show when={field.required}>
                    <span style={{ fg: theme.warning }}> *</span>
                  </Show>
                  <Show when={field.description}>
                    <span style={{ fg: theme.textMuted }}> · {display(field.description ?? "")}</span>
                  </Show>
                </text>
                <input
                  ref={(r) => (inputs[i()] = r)}
                  value={typed[field.name] ?? ""}
                  placeholder={display(fieldHint(field))}
                  placeholderColor={theme.textMuted}
                  backgroundColor={theme.backgroundElement}
                  focusedBackgroundColor={theme.backgroundElement}
                  cursorColor={theme.primary}
                  onInput={(value) => {
                    setTyped(field.name, value)
                    setErrors(field.name, undefined)
                  }}
                  onMouseDown={() => focus(i())}
                />
                <Show when={errors[field.name]}>
                  {(error) => <text fg={theme.error}>{display(error())}</text>}
                </Show>
              </box>
            )}
          </For>
        </box>
      </Show>
      <Show when={failure()}>
        {(why) => (
          <text fg={theme.error} wrapMode="word">
            {display(why())}
          </text>
        )}
      </Show>
      <text fg={theme.textMuted} paddingBottom={1}>
        {busy()
          ? "Asking the office…"
          : props.fields.length > 1
            ? `tab next field · enter on the last or ctrl+s ${props.action}`
            : `enter ${props.action}`}
      </text>
    </box>
  )
}
