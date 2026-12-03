import { formFields, OfficeError } from "@opencorp/client"
import { type Session, SessionMode, type SopForm } from "@opencorp/protocol"
import { onMount } from "solid-js"
import { useOffice } from "../context/office"
import { MODE_MEANING } from "../routes/session/dialog-mode"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { DialogPrompt } from "../ui/dialog-prompt"
import { DialogSelect } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { display } from "../util/printable"
import { DialogForm } from "./dialog-form"

/** Where `/sop` starts a thread: typing in chat or thread `session`, the thread then opened with `onStarted`; or on
 *  the home screen, employee `person`'s, in a folder that starts as `cwd`. */
export type SopFrom = { session: string; onStarted: (thread: Session) => void } | { person: string; cwd: string }

/**
 * `/sop`: returns what starts an SOP thread from `SopFrom`. It reads the SOPs the person may start there, each with its
 * start's form (a list that can't be read, or is empty, says so in a toast: in a chat or on the home screen, only the
 * CEO or someone up the employee's chain may start one, and the office says so to anyone else); a dialog picks one,
 * then on the home screen the folder and the mode (`auto` to begin with), then a form takes its inputs (`DialogForm`),
 * and the office starts the thread. A start from a session hands the thread to `onStarted`; one from the home screen,
 * where no view shows threads, names it in a toast and says where to find it.
 */
export function useSopStart() {
  const office = useOffice()
  const dialog = useDialog()
  const toast = useToast()
  const { theme } = useTheme()

  function start(from: SopFrom, form: SopForm, home?: { cwd: string; mode: SessionMode }) {
    dialog.replace(() => (
      <DialogForm
        title={`Start ${form.name}`}
        intro={form.description}
        fields={formFields(form.inputs)}
        action="start"
        onSubmit={async (inputs) => {
          const thread =
            "session" in from
              ? await office.client.sessions.startSop(from.session, { sop: form.name, inputs })
              : await office.client.people.startSop(from.person, { sop: form.name, inputs, ...home! })
          dialog.clear()
          await office.putSessions([thread])
          if ("session" in from) return from.onStarted(thread)
          toast.show({
            title: `${display(thread.name ?? form.name)} started`,
            message: `Find it in the picker of a chat with @${display(thread.person)}.`,
            variant: "success",
            duration: 8000,
          })
        }}
      />
    ))
  }

  function folder(from: SopFrom & { cwd: string }, form: SopForm) {
    dialog.replace(() => (
      <DialogPrompt
        title={`Folder for ${display(form.name)}`}
        description={() => <text fg={theme.textMuted}>The folder the thread works in.</text>}
        value={from.cwd}
        onConfirm={(value) => {
          const cwd = value.trim()
          if (cwd) mode(from, form, cwd)
        }}
      />
    ))
  }

  function mode(from: SopFrom, form: SopForm, cwd: string) {
    dialog.replace(() => (
      <DialogSopMode name={form.name} onPick={(picked) => start(from, form, { cwd, mode: picked })} />
    ))
  }

  return async (from: SopFrom) => {
    const person = "session" in from ? office.state.sessions.find((s) => s.id === from.session)?.person : from.person
    let forms: SopForm[]
    try {
      const { sessions, people } = office.client
      forms = "session" in from ? await sessions.sops(from.session) : await people.sops(from.person)
    } catch (error) {
      dialog.clear()
      const variant = error instanceof OfficeError && error.status < 500 ? "warning" : "error"
      return toast.show({ title: "No SOP thread can start here", message: errorMessage(error), variant })
    }
    if (forms.length === 0) {
      dialog.clear()
      return toast.show({ message: `@${display(person ?? "")} lists no SOPs`, variant: "info" })
    }
    dialog.replace(() => (
      <DialogSelect
        title={`Start an SOP thread of @${display(person ?? "")}`}
        placeholder="Search SOPs"
        options={forms.map((form) => ({
          title: display(form.name),
          value: form,
          description: form.description ? display(form.description) : undefined,
        }))}
        onSelect={(option) => ("session" in from ? start(from, option.value) : folder(from, option.value))}
      />
    ))
  }
}

/** Picks the mode a thread of SOP `name` starts in, from the four, `auto` marked to begin with. */
function DialogSopMode(props: { name: string; onPick: (mode: SessionMode) => void }) {
  const dialog = useDialog()
  // Wide enough for each mode's line on a 100-column terminal.
  onMount(() => dialog.setSize("xlarge"))
  return (
    <DialogSelect<SessionMode>
      title={`Mode for ${display(props.name)}`}
      options={SessionMode.options.map((mode) => ({ title: mode, value: mode, description: MODE_MEANING[mode] }))}
      current="auto"
      onSelect={(option) => props.onPick(option.value)}
    />
  )
}
