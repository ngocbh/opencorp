import { OfficeError } from "@opencorp/client"
import type { Question } from "@opencorp/protocol"
import type { ToastContext } from "../../ui/toast"
import { errorMessage } from "../../util/error"

/** What a card reads of the office: its questions, and a re-read of one. */
interface Questions {
  readonly state: { readonly questions: Readonly<Record<string, Question | undefined>> }
  refreshQuestion(id: string): Promise<void>
}

/**
 * Says why the office refused an answer to question `id`. A 409 re-reads the question first, since the office refuses
 * one that is no longer open alike, whatever closed it: one answered meanwhile shows `answered`, and one gone stale
 * calls `stale`, where given (a card that closes on a stale question says why itself). Any other refusal, or a question
 * still open, shows the office's own words.
 */
export async function showRefusal(
  office: Questions,
  toast: Pick<ToastContext, "show">,
  id: string,
  error: unknown,
  words: { answered: string; stale?: () => void },
): Promise<void> {
  if (error instanceof OfficeError && error.status === 409) {
    await office.refreshQuestion(id).catch(() => {})
    const status = office.state.questions[id]?.status
    if (status === "answered" || status === "consumed")
      return toast.show({ message: words.answered, variant: "warning" })
    if (status === "stale") return words.stale?.()
  }
  toast.show({ title: "Answering failed", message: errorMessage(error), variant: "error" })
}
