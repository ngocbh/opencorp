/** A session's cost cap tree: the session whose cap it spends from, what that cap's pinned company says of it, and
 *  who may raise it. */
import { CompanyDefaults } from "@opencorp/protocol"
import type { z } from "zod"
import type { CompanyGit } from "../../company/git.ts"
import { type CompanyRepo, loadRepo } from "../../company/loader.ts"
import type { SessionRecord, Store } from "../store/store.ts"
import { approverOf } from "./harness.ts"
import { HarnessError } from "./state.ts"

/** What a cap tree's root's pinned company says of the tree's cap. */
export interface CapPolicy {
  /** The company's defaults: the cap of a root with none of its own. */
  defaults: z.output<typeof CompanyDefaults>
  /** Who answers for the root (`approverOf`): they may raise the cap. */
  approver: string | null
  /** The manager of the root's person, else the CEO: they get the item to raise the cap, and may raise it. */
  manager: string | null
}

/** The id of the root of `session`'s cap tree: the session whose cap it spends from, itself when it has its own. */
export function capRootId(session: Pick<SessionRecord, "id" | "cap_session_id">): string {
  return session.cap_session_id ?? session.id
}

/** The root of `session`'s cap tree as stored; `session` itself when it has its own cap, or its root is gone. */
export function capRoot(store: Pick<Store, "getSession">, session: SessionRecord): SessionRecord {
  return session.cap_session_id === null ? session : (store.getSession(session.cap_session_id) ?? session)
}

/** What `repo`, `root`'s pinned company, says of the cap of the tree `root` is the root of. */
export function capPolicy(repo: CompanyRepo, root: SessionRecord): CapPolicy {
  const ceo = repo.company?.ceo ?? null
  return {
    defaults: repo.company?.defaults ?? CompanyDefaults.parse({}),
    approver: approverOf(root, ceo),
    manager: repo.people.get(root.person)?.manager ?? ceo,
  }
}

/** `capPolicy` of `root`, its company read at its pinned commit. */
export async function capPolicyAt(git: Pick<CompanyGit, "pin">, root: SessionRecord): Promise<CapPolicy> {
  return capPolicy(loadRepo(await git.pin(root.repo_commit)), root)
}

/**
 * Refuses `by`'s raise of `session`'s cost cap with 403 `forbidden` unless they are its cap tree's root's approver
 * or the manager of the root's person (`capPolicy`), each as the root's pinned company names them. A raise on any
 * session of the tree is a raise of the root's cap, so a thread's own approver is no one's to pass.
 */
export async function checkRaise(
  git: Pick<CompanyGit, "pin">,
  store: Pick<Store, "getSession">,
  session: SessionRecord,
  by: string,
): Promise<void> {
  const { approver, manager } = await capPolicyAt(git, capRoot(store, session))
  if (by === approver || by === manager) return
  const who = [...new Set([approver, manager].filter((handle) => handle !== null))].map((handle) => `@${handle}`)
  const only = who.length === 0 ? "nobody may" : `only ${who.join(" or ")} may`
  throw new HarnessError(403, "forbidden", `${only} raise this cost cap`)
}
