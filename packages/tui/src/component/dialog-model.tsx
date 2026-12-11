import { ModelName, type Connection, type ModelList } from "@opencorp/protocol"
import { TextAttributes } from "@opentui/core"
import * as fuzzysort from "fuzzysort"
import { createEffect, createMemo, createSignal, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useKV } from "../context/kv"
import { samePick, useLocal, type ModelPick } from "../context/local"
import { useOffice } from "../context/office"
import { useRoute } from "../context/route"
import { useTheme } from "../context/theme"
import { isBackgroundOpen, sessionModel } from "@opencorp/client"
import { useDialog } from "../ui/dialog"
import { DialogPrompt } from "../ui/dialog-prompt"
import { DialogSelect, type DialogSelectOption, type DialogSelectRef } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { display } from "../util/printable"
import { DialogConnect } from "./dialog-connect"

/** A row's value: a model on a connection, or `model: null` for typing a model name there. */
type Choice = { connection: string; model: string | null }

/** What a pick on the home screen does while new chats don't start on the last pick: nothing for them. */
const HOME_PICK_NOTE =
  "New chats start on the agent's model or the office default. Turn on 'Start new chats on my last pick' to use this."

const TYPED = "Type a model name…"

/**
 * `/model`: switches the open chat's model, or on the home screen records the pick. With `connection`, the
 * highlight goes to that connection's first row once its models are listed.
 */
export function DialogModel(props: { connection?: string }) {
  const dialog = useDialog()
  const office = useOffice()
  const local = useLocal()
  const kv = useKV()
  const route = useRoute()
  const toast = useToast()
  const { theme } = useTheme()
  const [query, setQuery] = createSignal("")
  const [lists, setLists] = createStore<Record<string, ModelList>>({})
  const sessionID = () => (route.data.type === "session" ? route.data.sessionID : undefined)
  const session = createMemo(() => office.state.sessions.find((s) => s.id === sessionID()))
  let switching = false
  const [select, setSelect] = createSignal<DialogSelectRef<Choice>>()
  let moved = !props.connection
  createEffect(() => {
    if (moved || !lists[props.connection!]) return
    const row = connectionRows().find((r) => r.value.connection === props.connection)
    const ref = select()
    if (!row || !ref) return
    moved = true
    // After DialogSelect's own move to the session's model, which waits a tick too.
    setTimeout(() => ref.moveTo(row.value), 0)
  })

  onMount(async () => {
    dialog.setSize("large")
    const list = await office.refreshConnections().catch((e) => {
      toast.show({ variant: "error", message: `Couldn't list connections: ${errorMessage(e)}` })
    })
    // On failure the last list, if any, still offers its connections.
    for (const c of (list ?? office.connections())?.connections ?? [])
      office.client.connections.models(c.name).then(
        (m) => setLists(c.name, m),
        (e) =>
          setLists(c.name, {
            connection: c.name,
            models: [],
            listed: false,
            error: errorMessage(e),
          }),
      )
  })

  // DialogSelect moves the selection to `current` whenever it changes, so a session update that
  // keeps the model must not hand it a new object.
  const current = createMemo(
    () => {
      const s = session()
      if (!s) return undefined
      const { connection, model } = sessionModel(s, office.connections())
      return model ? { connection, model } : undefined
    },
    undefined,
    { equals: (a, b) => a?.connection === b?.connection && a?.model === b?.model },
  )

  /** A connection's models: its own first when the host doesn't list it, as the office does. */
  const modelsOf = (c: Connection) => {
    const ids = lists[c.name]?.models.map((m) => m.id) ?? []
    return c.model && !ids.includes(c.model) ? [c.model, ...ids] : ids
  }

  const connectionRows = createMemo(() =>
    (office.connections()?.connections ?? []).flatMap((c): DialogSelectOption<Choice>[] => {
      const list = lists[c.name]
      const category = `${c.name} (${c.provider})`
      const note = !list ? "listing…" : list.error ? `couldn't list: ${list.error}` : undefined
      const categoryView = note ? (
        <text>
          <span style={{ fg: theme.accent, attributes: TextAttributes.BOLD }}>{category}</span>
          <span style={{ fg: theme.textMuted }}> {note}</span>
        </text>
      ) : undefined
      const row = (title: string, model: string | null) => ({
        title,
        value: { connection: c.name, model },
        category,
        categoryView,
      })
      return [...modelsOf(c).map((m) => row(m, m)), ...(list && !list.listed ? [row(TYPED, null)] : [])]
    }),
  )

  const options = createMemo(() => {
    const rows = connectionRows()
    const needle = query()
    // Title matches count double, as in DialogSelect's own filter.
    if (needle)
      return fuzzysort
        .go(needle, rows, { keys: ["title", "category"], scoreFn: (r) => r[0].score * 2 + r[1].score })
        .map((x) => x.obj)
    const favorite = local.model.favorite()
    const recent = local.model.recent().filter((p) => !local.model.isFavorite(p))
    const shown = [...favorite, ...recent]
    // A fresh `{connection, model}`, so DialogSelect can match it with any row's value.
    const pickRow = (p: ModelPick, category: string) => ({
      title: p.model,
      description: p.connection,
      value: { connection: p.connection, model: p.model },
      category,
    })
    // A pick shows once, in Favorites or Recent, so one row is marked as the session's model.
    return [
      ...favorite.map((p) => pickRow(p, "Favorites")),
      ...recent.map((p) => pickRow(p, "Recent")),
      ...rows.filter((r) => r.value.model === null || !shown.some((p) => samePick(p, r.value as ModelPick))),
    ]
  })

  async function choose(choice: Choice) {
    if (choice.model !== null) return apply({ connection: choice.connection, model: choice.model })
    const typed = await DialogPrompt.show(dialog, `Model on ${choice.connection}`, { placeholder: TYPED })
    const model = typed?.trim()
    if (!model) return dialog.clear()
    // On home the pick is only saved, and a name the office refuses would fail every new chat started on it.
    if (!ModelName.safeParse(model).success) {
      dialog.clear()
      toast.show({ variant: "warning", message: "That model name can't be used" })
      return
    }
    await apply({ connection: choice.connection, model })
  }

  async function apply(pick: ModelPick) {
    const id = sessionID()
    if (!id) {
      local.model.pick(pick)
      dialog.clear()
      const note = kv.get("start_on_last_pick", false)
        ? `The next new chat starts on ${pick.connection}/${pick.model}`
        : HOME_PICK_NOTE
      toast.show({ variant: "info", message: note, duration: 8000 })
      return
    }
    if (switching) return
    switching = true
    try {
      await office.client.sessions.setModel(id, pick)
    } catch (e) {
      if (isBackgroundOpen(e)) askBackground(id, pick, errorMessage(e))
      else toast.error(e)
      return
    } finally {
      switching = false
    }
    switched(pick)
  }

  function switched(pick: ModelPick) {
    local.model.pick(pick)
    dialog.clear()
    toast.show({ variant: "success", message: `Next reply uses ${pick.connection}/${pick.model}` })
  }

  /** The office refused the switch to another connection with `why`: the employee's background calls run, which the
   *  fresh run it starts would stop. The person cancels them and switches, or keeps them, the chat staying where it is
   *  until they switch again. */
  function askBackground(id: string, pick: ModelPick, why: string) {
    dialog.replace(() => <DialogBackgroundOpen message={why} onCancel={() => void cancelAndSwitch(id, pick)} />)
  }

  async function cancelAndSwitch(id: string, pick: ModelPick) {
    if (switching) return
    switching = true
    try {
      await office.client.sessions.cancelBackground(id)
      await office.client.sessions.setModel(id, pick)
    } catch (e) {
      // Another call went to the background meanwhile: the person chooses again, over what runs now.
      if (isBackgroundOpen(e)) return askBackground(id, pick, errorMessage(e))
      dialog.clear()
      toast.error(e)
      return
    } finally {
      switching = false
    }
    switched(pick)
  }

  return (
    <DialogSelect<Choice>
      title="Select model"
      placeholder="Search models"
      options={options()}
      current={current()}
      flat={true}
      skipFilter={true}
      // Rows shift as late lists arrive and favorites move; keep the highlight on its model.
      preserveSelection={true}
      onFilter={setQuery}
      ref={setSelect}
      onSelect={(option) => void choose(option.value)}
      actions={[
        {
          command: "model.dialog.favorite",
          title: "favorite",
          disabled: (option) => option?.value.model == null,
          onTrigger: (option) => {
            const { connection, model } = option.value
            if (model !== null) local.model.toggleFavorite({ connection, model })
          },
        },
        {
          command: "model.dialog.connect",
          title: "connect",
          hidden: !office.canManage(),
          onTrigger: () => dialog.replace(() => <DialogConnect />),
        },
      ]}
    />
  )
}

/** A switch to another connection the office refused while the employee's background calls run: its `message`, and
 *  the two ways on, cancel them and switch (`onCancel`), or keep them, which closes the dialog and changes nothing. */
function DialogBackgroundOpen(props: { message: string; onCancel: () => void }) {
  const dialog = useDialog()
  const { theme } = useTheme()
  return (
    <DialogSelect<"cancel" | "keep">
      title="Background calls running"
      titleView={
        <box flexShrink={1} gap={1}>
          <text fg={theme.text} attributes={TextAttributes.BOLD}>
            Background calls running
          </text>
          <text fg={theme.textMuted} wrapMode="word">
            {display(props.message)}
          </text>
        </box>
      }
      renderFilter={false}
      options={[
        { title: "Cancel them and switch", value: "cancel" },
        { title: "Keep them", value: "keep", description: "switch later, once they end" },
      ]}
      onSelect={(option) => (option.value === "cancel" ? props.onCancel() : dialog.clear())}
    />
  )
}
