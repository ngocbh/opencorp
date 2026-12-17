/** Changing a file in an employee's folder of the company repo (`rules.yaml`, `person.yaml`) as someone who oversees
 *  them: who may, checked at HEAD under the repo lock, and the write, which never loses an edit nobody committed nor
 *  leaves one behind when its commit fails. */
import fs from "node:fs"
import path from "node:path"
import { oversees } from "./access.ts"
import type { CompanyGit, LockedGit } from "./git.ts"
import { loadRepo } from "./loader.ts"

/** Why the office won't change an employee's file: `company_rule` for a company rule, which only a hand edit changes;
 *  `forbidden` for someone who doesn't oversee the employee; `refused` for a file that doesn't load, isn't a regular
 *  file, or has changes nobody committed. */
export class RulesRefused extends Error {
  override name = "RulesRefused"

  constructor(
    readonly code: "company_rule" | "forbidden" | "refused",
    message: string,
  ) {
    super(message)
  }
}

/** How many times a change of an employee's file checks its author again when commits land between that check and the
 *  repo lock. */
const OVERSEER_TRIES = 3

/**
 * Runs `change` holding the repo lock once `by` oversees agent `handle` (`oversees`) at HEAD as it stands under that
 * lock, so no commit of the office's, a chain change among them, lands between the check and the write. HEAD is read and
 * `by` checked there before the lock, which a pin needs; a HEAD that moved by the time the lock is held is checked again.
 * Refuses (`RulesRefused`) anyone else (`forbidden`), naming `what` of `handle`'s they may not change, and a HEAD that
 * keeps moving (`refused`).
 */
export async function asOverseer<T>(
  git: CompanyGit,
  handle: string,
  by: string,
  what: string,
  change: (locked: LockedGit) => Promise<T>,
): Promise<T> {
  for (let tries = 0; tries < OVERSEER_TRIES; tries++) {
    const head = await git.head()
    if (!oversees(loadRepo(await git.pin(head)), by, handle)) {
      const who = `only the CEO or someone @${handle} reports to, directly or up the chain`
      throw new RulesRefused("forbidden", `${who}, may change @${handle}'s ${what}`)
    }
    const done = await git.locked(async (locked) =>
      (await git.head()) === head ? { value: await change(locked) } : null,
    )
    if (done !== null) return done.value
  }
  throw new RulesRefused("refused", "the company repo kept changing; try again")
}

/** The bytes of `handle`'s file `name` in the clone, or null when it has none, to write back changed. Refuses one that
 *  differs from `head` (HEAD's bytes of it, null for none), which a write would lose or commit unseen, and a folder or
 *  file that is a link or isn't a regular file, since a write through one would change a file outside the repo. */
export function cloneFile(root: string, handle: string, name: string, head: Uint8Array | null): Buffer | null {
  const rel = `people/${handle}/${name}`
  const folder = path.join(root, "people", handle)
  let real: string
  try {
    real = fs.realpathSync(folder)
  } catch {
    throw new RulesRefused("refused", `@${handle} has no folder in the company repo`)
  }
  if (real !== path.join(fs.realpathSync(root), "people", handle)) {
    throw new RulesRefused("refused", `people/${handle} must be a folder in the company repo`)
  }
  const stat = fs.lstatSync(path.join(folder, name), { throwIfNoEntry: false })
  if (stat !== undefined && !stat.isFile()) throw new RulesRefused("refused", `${rel} must be a regular file`)
  const bytes = stat === undefined ? null : fs.readFileSync(path.join(folder, name))
  const changed = head === null ? bytes !== null : bytes === null || !bytes.equals(head)
  if (changed) throw new RulesRefused("refused", `${rel} has changes nobody committed; commit or discard them first`)
  return bytes
}

/** Writes `text` as `handle`'s file `name` and commits it through `locked` with `message`; the clone's file is put back
 *  as it was (`before`, null for none) if that fails, unless the commit is known to have landed. */
export async function writeFile(
  locked: LockedGit,
  git: CompanyGit,
  handle: string,
  name: string,
  text: string,
  message: string,
  before: Buffer | null,
): Promise<void> {
  const rel = `people/${handle}/${name}`
  const file = path.join(git.root, rel)
  const head = await git.head()
  try {
    overwrite(file, text)
    await locked.commit([rel], message)
  } catch (error) {
    // Put back over a commit that landed, the old file would be read, and committed, by the next change.
    const landed = await git.head().catch(() => null)
    if (landed === null || landed === head) {
      if (before === null) fs.rmSync(file, { force: true })
      else overwrite(file, before)
    }
    throw error
  }
}

/** Writes `data` to `file`, creating it, never through a symlink. */
function overwrite(file: string, data: string | Buffer): void {
  const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = fs.constants
  const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o644)
  try {
    fs.writeFileSync(fd, data)
  } finally {
    fs.closeSync(fd)
  }
}
