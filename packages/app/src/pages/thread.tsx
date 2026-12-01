import { useParams } from "@solidjs/router"
import { Show } from "solid-js"
import { ThreadPage } from "../threads/thread"

/** One SOP or ask thread: a fresh page for each thread id, so nothing of the last thread carries over. */
export default function Thread() {
  const params = useParams()
  return (
    <Show keyed when={params.id}>
      {(id) => <ThreadPage id={id} />}
    </Show>
  )
}
