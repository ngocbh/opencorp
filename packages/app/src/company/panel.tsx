import type { Group, Person, RunSummary } from "@opencorp/protocol"
import { isMissingRoute, lastEsc, statusLabel, threadLabel } from "@opencorp/client"
import { A } from "@solidjs/router"
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  type ParentProps,
} from "solid-js"
import { useOffice } from "../data/office"
import { ACTIVE } from "../data/snapshot"
import { DEFAULT_QUERY, hrefOf } from "../runs/query"
import { flowText, shortId } from "../runs/format"
import { StartSop } from "../threads/start"
import { endedRun, pausedNote, personThreads, threadName } from "../threads/threads"
import { sourceHref } from "./address"
import { sessionCost } from "./format"

const MUTED = "text-neutral-500 dark:text-neutral-400"

/** One of the panel's parts, named by its heading. */
function Section(props: ParentProps<{ title: string }>) {
  const id = createUniqueId()
  return (
    <div role="group" aria-labelledby={id} class="mt-4">
      <h3 id={id} class="font-medium">
        {props.title}
      </h3>
      {props.children}
    </div>
  )
}

/** How many of a person's runs the panel lists. */
const RECENT = 5

/**
 * A person's side panel: their fields from person.yaml, manager and reports, groups, active sessions with what each is
 * doing, their SOP and ask threads (an agent who lists SOPs has "Start an SOP" for the CEO and those up their chain,
 * and says why not to anyone else), and their recent runs. Beside the list it's a complementary region; on a phone
 * it's a full-width modal sheet over it.
 */
export function Panel(props: {
  person: Person
  manager?: Person
  reports: Person[]
  groups: Map<string, Group>
  onSelect: (handle: string) => void
  onClose: () => void
  /** Whether it's a sheet over everything (a phone), so a modal dialog. */
  modal: boolean
  /** Where focus goes back to when the panel closes. */
  returnTo: () => HTMLElement | undefined
}) {
  const office = useOffice()
  /** The person's current work: main and side sessions in an active status (profile_manager work is the office's). */
  const sessions = createMemo(() =>
    office.state.sessions.filter(
      (x) => x.person === props.person.handle && (x.kind === "main" || x.kind === "side") && ACTIVE.includes(x.status),
    ),
  )
  /** Their SOP and ask threads: the live ones, and those whose result waits to be dismissed. */
  const threads = createMemo(() => personThreads(office.state.sessions, props.person.handle))
  // An ended thread ended as its last run did: read once.
  createEffect(() => {
    for (const x of threads()) {
      const run = endedRun(x)
      if (run) office.loadRunEnd(run)
    }
  })
  /** Their work item ids, as one string: unchanged by updates that don't change the set. */
  const workItemIds = createMemo(() =>
    [...new Set(sessions().flatMap((x) => (x.work_item_id ? [x.work_item_id] : [])))].sort().join(" "),
  )
  // Sessions carry no title, so "now doing" is their work item's: read when the panel shows a new one, not on every
  // session update (a failed read would be tried again each time).
  createEffect(
    on(workItemIds, (ids) => {
      for (const id of ids.split(" ")) if (id) office.loadWorkItem(id)
    }),
  )
  /** Their newest runs, driven or taken part in, read when the panel opens on them; undefined until read. */
  const [runs, setRuns] = createSignal<RunSummary[]>()
  /** Why they couldn't be read: a failure, or an office older than Run Logs (it has no runs route). */
  const [runsFailed, setRunsFailed] = createSignal<"failed" | "unavailable">()
  createEffect(
    on(
      () => props.person.handle,
      (person) => {
        let current = true
        onCleanup(() => (current = false))
        setRuns(undefined)
        setRunsFailed(undefined)
        office.client.runs.list({ person, limit: RECENT }).then(
          (page) => current && setRuns(page.runs.slice(0, RECENT)),
          (error) => {
            if (current) setRunsFailed(isMissingRoute(error) ? "unavailable" : "failed")
            if (!isMissingRoute(error)) console.error("Failed to read a person's runs", { person, error })
          },
        )
      },
    ),
  )
  const headingId = createUniqueId()
  let root!: HTMLDivElement
  let heading!: HTMLHeadingElement
  // Focus moves into the panel when it opens and when it moves to someone else (the manager button it was on may be
  // gone), not when a newer copy of the same person comes in: that would take it from a form being filled in here.
  const handle = createMemo(() => props.person.handle)
  createEffect(on(handle, () => heading.focus()))
  // Escape closes the panel from anywhere but a text field or a select, which have their own use for it (a search box
  // clears); a checkbox or radio has none.
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return
    if (e.target instanceof Element && e.target.closest("input:not([type=checkbox]):not([type=radio]), select, textarea")) return
    props.onClose()
  }
  onMount(() => document.addEventListener("keydown", onKey))
  onCleanup(() => {
    document.removeEventListener("keydown", onKey)
    // After this update: on a phone the list is inert until the panel has gone. Focus that's somewhere else on the
    // page (the search box, say) stays there.
    queueMicrotask(() => {
      const at = document.activeElement
      if (!at || at === document.body || root.contains(at)) props.returnTo()?.focus()
    })
  })
  return (
    // A div: <aside> can't take the dialog role.
    <div
      ref={root}
      role={props.modal ? "dialog" : "complementary"}
      aria-modal={props.modal ? "true" : undefined}
      aria-labelledby={headingId}
      class="fixed inset-0 z-10 overflow-y-auto bg-white p-4 md:sticky md:top-0 md:inset-auto md:max-h-screen md:w-80 md:shrink-0 md:self-start md:border-l md:border-neutral-200 dark:bg-neutral-950 dark:md:border-neutral-800"
    >
      <div class="flex items-start justify-between gap-2">
        <h2 id={headingId} ref={heading} tabindex={-1} class="rounded text-lg font-semibold outline-none focus-visible:ring-2">
          {props.person.name}
        </h2>
        <button
          type="button"
          aria-label="Close"
          class="grid h-8 w-8 shrink-0 place-items-center rounded hover:bg-neutral-100 dark:hover:bg-neutral-800"
          onClick={() => props.onClose()}
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
      <p class={`text-sm ${MUTED}`}>
        @{props.person.handle} · {props.person.kind} · {props.person.title}
      </p>
      <dl class="mt-3 grid grid-cols-[auto_1fr] gap-x-3 text-sm">
        <dt class={MUTED}>Home office</dt>
        <dd>{props.person.home_office ?? "—"}</dd>
        <dt class={MUTED}>Tools</dt>
        <dd>{(props.person.tools ?? []).join(", ") || "—"}</dd>
        <Show when={props.person.kind === "agent"}>
          <dt class={MUTED}>Model</dt>
          <dd>{props.person.model ?? "the office's default"}</dd>
        </Show>
      </dl>
      <p class={`mt-2 text-xs ${MUTED}`}>From person.yaml at the last commit; the profile isn't shown here yet.</p>
      {/* The router follows the link; the panel closes as it does. */}
      <a
        href={sourceHref(`people/${props.person.handle}`)}
        onClick={() => props.onClose()}
        class="mt-2 inline-block rounded text-sm underline outline-none focus-visible:ring-2"
      >
        View source
      </a>
      <Section title="Manager">
        <Show
          when={props.manager}
          fallback={
            <p class="text-sm">
              {props.person.manager ? `@${props.person.manager}, who isn't in the company` : "None"}
            </p>
          }
        >
          {(m) => (
            <p class="text-sm">
              <button type="button" class="underline" onClick={() => props.onSelect(m().handle)}>
                {m().name}
              </button>{" "}
              <span class={MUTED}>@{m().handle}</span>
            </p>
          )}
        </Show>
      </Section>
      <Section title="Reports">
        <Show when={props.reports.length} fallback={<p class="text-sm">None</p>}>
          <ul aria-label="Reports" class="text-sm">
            <For each={props.reports}>
              {(r) => (
                <li>
                  {r.name} <span class={MUTED}>@{r.handle}</span>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Section>
      <Section title="Groups">
        <p class="flex flex-wrap gap-1 text-sm">
          <For each={props.person.groups ?? []} fallback={<span>None</span>}>
            {(id) => <span class="rounded bg-neutral-100 px-1.5 dark:bg-neutral-800">{props.groups.get(id)?.name ?? id}</span>}
          </For>
        </p>
      </Section>
      <Section title="Active sessions">
        <Show when={sessions().length} fallback={<p class="text-sm">None</p>}>
          <ul aria-label="Active sessions" class="space-y-1 text-sm">
            <For each={sessions()}>
              {(x) => (
                <li>
                  {/* The office prices yian tokens only; a harness session's spend isn't known here. */}
                  {statusLabel(x)} ·{" "}
                  {x.harness === "yian" ? sessionCost(x.cost ?? 0, x.subscription_cost ?? 0, x.unpriced) : "unpriced"} ·{" "}
                  {x.office}
                  <Show when={x.work_item_id ? office.state.workItems[x.work_item_id] : undefined}>
                    {(w) => <> · now doing: {w().title}</>}
                  </Show>
                  <Show when={lastEsc(x, office.me())}>{(esc) => <> · {esc()}</>}</Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Section>
      <Section title="Threads">
        <Show when={threads().length} fallback={<p class="text-sm">None</p>}>
          <ul aria-label="Threads" class="space-y-1 text-sm">
            <For each={threads()}>
              {(x) => (
                <li>
                  <A href={`/threads/${x.id}`} class="rounded underline outline-none focus-visible:ring-2">
                    {threadName(x)}
                  </A>{" "}
                  · {threadLabel(x, office.me(), office.runEnds[endedRun(x) ?? ""])}
                  <Show when={pausedNote(x, Object.values(office.state.questions))}>
                    {(note) => <p class={`text-xs ${MUTED}`}>Paused: {note()}</p>}
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
        {/* Keyed: the form of one employee's SOPs never carries over to the next. */}
        <Show when={props.person.kind === "agent" && (props.person.sops ?? []).length > 0}>
          <Show keyed when={props.person.handle}>
            {(handle) => (
              <div class="mt-2">
                <StartSop handle={handle} />
              </div>
            )}
          </Show>
        </Show>
      </Section>
      <Section title="Recent runs">
        <Show
          when={!runsFailed()}
          fallback={
            <p class={runsFailed() === "unavailable" ? `text-sm ${MUTED}` : "text-sm"}>
              {runsFailed() === "unavailable" ? "Not available on this office yet." : "Couldn't read the runs."}
            </p>
          }
        >
          <Show when={runs()} fallback={<p class={`text-sm ${MUTED}`}>Reading…</p>}>
            {(rs) => (
              <Show when={rs().length} fallback={<p class="text-sm">None</p>}>
                <ul aria-label="Recent runs" class="space-y-1 text-sm">
                  <For each={rs()}>
                    {(r) => (
                      <li>
                        <A href={`/runs/${r.run_id}`} class="font-mono underline">
                          {shortId(r.run_id)}
                        </A>{" "}
                        · {r.status} · {flowText(r)}
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            )}
          </Show>
        </Show>
        <Show when={runsFailed() !== "unavailable"}>
          <A
            href={hrefOf(`@${props.person.handle} ${DEFAULT_QUERY}`)}
            class="mt-1 inline-block rounded text-sm underline outline-none focus-visible:ring-2"
          >
            All runs
          </A>
        </Show>
      </Section>
    </div>
  )
}
