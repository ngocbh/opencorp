/** Who may change a person's profile, hire under a manager, or oversee an employee (start its SOPs, save its rules),
 *  and the commit line that names who did. */
import { Handle } from "@opencorp/protocol"
import type { CompanyRepo } from "./loader.ts"

/** Whether `actor` is a human on the manager chain that starts at `start` (`start` itself included). */
export function inManagerChain(repo: CompanyRepo, actor: string, start: string | null): boolean {
  // Lint reports a manager cycle but doesn't stop one reaching the working tree, so the walk remembers where it went.
  const seen = new Set<string>()
  for (let handle = start; handle !== null && !seen.has(handle); ) {
    seen.add(handle)
    const found = repo.people.get(handle)
    if (found === undefined) return false
    if (handle === actor) return found.kind === "human"
    handle = found.manager
  }
  return false
}

/** Whether `actor` may change `handle`'s profile: the CEO always, otherwise a human on the person's manager chain. */
export function mayEditProfile(repo: CompanyRepo, actor: string, handle: string): boolean {
  if (actor === repo.company?.ceo) return true
  const target = repo.people.get(handle)
  return target !== undefined && inManagerChain(repo, actor, target.manager)
}

/** Whether `actor` may hire someone reporting to `manager`, which writes the new hire's profile: the CEO, or a
 *  human who would have profile access to them (`manager` or a human above them). */
export function mayHireUnder(repo: CompanyRepo, actor: string, manager: string): boolean {
  return actor === repo.company?.ceo || inManagerChain(repo, actor, manager)
}

/** Whether `actor` oversees employee `handle`: a human of the company who is its CEO or up the employee's manager
 *  chain (its manager, theirs, and so on). Only people count: an AI manager on the chain never does, but the walk goes
 *  on through it (`inManagerChain`), so a human above it does. The employee isn't on its own chain, and an employee the
 *  company lacks has none. Those who oversee an employee start its SOPs and save its rules. */
export function oversees(repo: CompanyRepo, actor: string, handle: string): boolean {
  const employee = repo.people.get(handle)
  if (employee === undefined || repo.people.get(actor)?.kind !== "human") return false
  return actor === repo.company?.ceo || inManagerChain(repo, actor, employee.manager)
}

/** Whether `actor` may start employee `handle`'s SOP threads, and read their start forms, outside a chat or in one:
 *  one who oversees it (`oversees`). */
export function mayStartSops(repo: CompanyRepo, actor: string, handle: string): boolean {
  return oversees(repo, actor, handle)
}

/** Everyone who may start employee `handle`'s SOPs (`mayStartSops`): those up its chain, nearest first, then the CEO. */
export function sopStarters(repo: CompanyRepo, handle: string): string[] {
  const walked: string[] = []
  for (let at = repo.people.get(handle)?.manager ?? null; at !== null && !walked.includes(at); ) {
    walked.push(at)
    at = repo.people.get(at)?.manager ?? null
  }
  const ceo = repo.company?.ceo
  return [...new Set(ceo ? [...walked, ceo] : walked)].filter((actor) => mayStartSops(repo, actor, handle))
}

/** The commit-message body line naming `actor`, blank line first. A RangeError if `actor` isn't a handle, so the
 *  line can't carry a trailer of its own. */
export function actorLine(actor: string): string {
  if (!Handle.safeParse(actor).success) throw new RangeError("actor is not a handle")
  return `\n\nActor: @${actor}`
}
