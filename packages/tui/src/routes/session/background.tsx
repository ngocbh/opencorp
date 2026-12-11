import type { BackgroundCall, Session } from "@opencorp/protocol"
import { isNotYourChat } from "@opencorp/client"
import { useTuiConfig } from "../../config"
import { useOffice } from "../../context/office"
import { OPENCORP_BASE_MODE, useBindings, useCommandShortcut } from "../../keymap"
import { useToast } from "../../ui/toast"
import { errorMessage } from "../../util/error"
import { Locale } from "../../util/locale"
import { LIVE } from "../../util/status"

/** How long after the first press says what runs in the background a second press cancels it, as Claude Code's. */
export const AGAIN_MS = 3000

/** `@minh's 2 background calls (shell 1 cmd 1, codex 1 turn 1)`: `person`'s open `calls`, by label. */
export function backgroundSummary(person: string, calls: readonly BackgroundCall[]) {
  const count = Locale.pluralize(calls.length, "background call", "{} background calls")
  return `@${person}'s ${count} (${calls.map((call) => call.label).join(", ")})`
}

/**
 * Ctrl+X Ctrl+K in an employee's chat: the first press reads the chat's background calls (the commands and Codex or
 * Claude Code turns the employee left running) and only says what a second press would cancel; a second within
 * `AGAIN_MS` of that cancels those it listed that are still open, none that started since, and the reply goes on. A
 * press later than that is a first press again, and so is one after a press that found nothing. Esc stops only the
 * turn. `enabled` is false where the session runs no background calls of its own: a Codex or Claude Code session,
 * which runs its own turns.
 */
export function useCancelBackground(props: { session: () => Session | undefined; enabled: () => boolean }) {
  const office = useOffice()
  const toast = useToast()
  const tuiConfig = useTuiConfig()
  const key = useCommandShortcut("session.background.cancel")
  // Until when a press cancels rather than reads, once a read found calls open.
  let armedUntil = 0
  // The handles of the calls that read listed: the cancel names them, so it can't take a call the toast never showed.
  let listed: string[] = []
  // A press while the office answers the last one is dropped: it can't be told which of the two it would follow.
  let pending = false

  async function press() {
    const session = props.session()
    if (!session || pending) return
    pending = true
    const armed = Date.now() <= armedUntil
    armedUntil = 0
    try {
      if (armed) {
        const { cancelled } = await office.client.sessions.cancelBackground(session.id, { handles: listed })
        const message =
          cancelled === 0
            ? `@${session.person}'s background calls had ended`
            : `Cancelled ${Locale.pluralize(cancelled, "{} background call", "{} background calls")}`
        toast.show({ variant: "success", message })
        return
      }
      const { calls } = await office.client.sessions.backgroundCalls(session.id)
      if (calls.length === 0) {
        toast.show({ variant: "info", message: `@${session.person} has no background calls running` })
        return
      }
      listed = calls.map((call) => call.handle)
      armedUntil = Date.now() + AGAIN_MS
      toast.show({
        variant: "warning",
        message: `Press ${key()} again to cancel ${backgroundSummary(session.person, calls)}`,
        duration: AGAIN_MS,
      })
    } catch (error) {
      if (isNotYourChat(error)) toast.show({ title: "Not your chat", message: errorMessage(error), variant: "warning" })
      else toast.show({ title: "Cancelling background calls failed", message: errorMessage(error), variant: "error" })
    } finally {
      pending = false
    }
  }

  // The command in its own layer, with no mode, so the palette lists it; its key only where the chat has the keys.
  useBindings(() => ({
    commands: [
      {
        namespace: "palette",
        name: "session.background.cancel",
        title: "Cancel background calls",
        category: "Session",
        enabled: props.enabled() && LIVE.includes(props.session()?.status ?? "ended"),
        run: () => void press(),
      },
    ],
  }))
  useBindings(() => ({
    mode: OPENCORP_BASE_MODE,
    bindings: tuiConfig.keybinds.gather("session.background", ["session.background.cancel"]),
  }))
}
