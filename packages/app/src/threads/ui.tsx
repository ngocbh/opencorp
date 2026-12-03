// What a thread's page and the start of an SOP thread share: their classes, a part of the page, and how a failure and
// a sentence read.
import { createUniqueId, type ParentProps } from "solid-js"

export const MUTED = "text-neutral-500 dark:text-neutral-400"
export const RING = "outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 dark:focus-visible:ring-neutral-100"
export const LINK = `rounded underline ${RING}`
export const BUTTON = `rounded border border-neutral-300 px-2 py-0.5 text-sm hover:bg-neutral-100 disabled:opacity-60 dark:border-neutral-700 dark:hover:bg-neutral-900 ${RING}`
export const PRIMARY = `rounded bg-neutral-900 px-3 py-0.5 text-sm text-white disabled:opacity-60 dark:bg-neutral-100 dark:text-neutral-900 ${RING}`
export const FIELD = "block w-full rounded border border-neutral-300 px-2 py-1 text-sm dark:border-neutral-700 dark:bg-neutral-900"
export const ALERT = "text-sm text-red-700 dark:text-red-400"
/** A bordered box of the page: a question's card, an inbox's form. */
export const BOX = "space-y-2 rounded border border-neutral-200 p-3 dark:border-neutral-800"

/** A failed request's message. */
export const why = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** `words` as the start of a sentence: its first letter capitalised. */
export const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1)

/** One part of the thread's page, named by its heading. */
export function Part(props: ParentProps<{ title: string }>) {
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
