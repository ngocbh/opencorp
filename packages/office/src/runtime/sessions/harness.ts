/** What every session harness offers: the card actions (`CardActor`) and what the session routes call
 *  (`SessionHarness`). The chat harness and the Codex sessions implement it; the routes and the cards call it.
 *  `approverOf` names who answers for a session. */
import type { Attachment, DeliveryReply, Message, RemoveRuleRequest, RuleList, SopForm, ThreadInboxes } from "@opencorp/protocol"
import type { CompanyGit } from "../../company/git.ts"
import { loadRepo } from "../../company/loader.ts"
import type { Image } from "./attachments.ts"
import type { Hooks } from "./hooks.ts"
import type { Live } from "../runs/records.ts"
import type { HostAnswer, HostWait } from "../sandbox/proxy.ts"
import type { QuestionRecord, SessionRecord } from "../store/store.ts"

/** The four ways a question is answered (`option`, `text`, `sent_back`, `interrupted`): the store's `answer_kind`. */
export type AnswerKind = NonNullable<QuestionRecord["answer_kind"]>

/** What the cards ask of the session actor: the chat harness or the Codex sessions. */
export interface CardActor {
  /** The hooks the questions extension adds the cards' checks and notifications to. */
  readonly hooks: Hooks
  /** Answer an open question as `by` after the `answerCheck` hooks and deliver it to its run; throws
   *  `HarnessError` (404 not_found, 409 not_open, 422 invalid_answer, ...). */
  answer(
    questionId: string,
    value: unknown,
    kind: AnswerKind,
    options?: { by?: string | null },
  ): Promise<QuestionRecord>
  /** Esc on a live session: its model questions are answered interrupted and the reply stops; throws
   *  `HarnessError` when the session has no run to stop. A card's stop names its `question`: refused 409
   *  `not_open` unless it is open with no other interrupt under way, and 409 `ending` while the session ends. `by`,
   *  when given, is the person who pressed it, kept as who last did; without a `question` they must be one of the
   *  session's people (`checkPeople`: 403 `not_your_chat` or `forbidden`). `seen` is the id of the newest message the
   *  view they pressed it in shows that isn't unread: only the turn it showed, or one their own message started since,
   *  is stopped. */
  interrupt(
    sessionId: string,
    options?: { question?: string | null; by?: string | null; seen?: string | null },
  ): Promise<void>
}

/** One of a session's background calls still open: its handle in the run, and the label its notes are signed with. */
export type BackgroundCall = { readonly handle: string; readonly label: string }

/** The office's harness for the session routes: the card actions, plus what the session routes call. Each call
 *  throws `HarnessError` for an API error (404 not_found, 409 not_live, 422 refused, 501 not_implemented, ...). */
export interface SessionHarness extends CardActor {
  /** Starts `handle`'s main chat in `cwd` on `harness`, opened by `openedBy`; `connection` and `model` are their
   *  pick, which the harness may pass over. */
  startSession(
    handle: string,
    cwd: string,
    options: {
      harness: SessionRecord["harness"]
      openedBy: string | null
      connection: string | null
      model: string | null
    },
  ): Promise<SessionRecord>
  /** Opens a profile-manager session over `handle`'s profile, opened by `by`, with `text` as its first message.
   *  Only the chat harness runs one; Codex sessions don't. */
  startManager?(handle: string, text: string, options?: { by?: string | null }): Promise<SessionRecord>
  /** A message from `by` (the opener when null): a turn, a steer, an answer or queued. An SOP thread's goes to its
   *  `inbox` (null: its message inbox); only an SOP thread takes one, which the chat harness runs. `images` were
   *  checked (`checkAttachments`); `text` is null only when the message is images alone. A session that takes no
   *  images refuses a message with some, 422 `not_supported`. */
  prompt(
    sessionId: string,
    text: string | null,
    options?: { by?: string | null; inbox?: string | null; images?: readonly Image[] },
  ): Promise<string>
  /** `value` from `by` (the opener when null) for an SOP thread's typed `inbox`, which only the thread's person sends:
   *  403 forbidden for anyone else, 409 no_inbox. The chat harness implements it. */
  sendValue?(sessionId: string, inbox: string, value: unknown, options?: { by?: string | null }): Promise<string>
  /** Steers the running reply as `by`; with no reply running it is a `prompt`. Takes `text` and `images` as `prompt`
   *  does. */
  steer(
    sessionId: string,
    text: string | null,
    options?: { by?: string | null; images?: readonly Image[] },
  ): Promise<string>
  /** A message from `by` (the opener when null) for the next turn, which the running reply never reads; anyone who may
   *  prompt may queue. Takes `text` and `images` as `prompt` does. The chat harness implements it, and a Codex or
   *  Claude Code session refuses it `422 not_supported`. */
  queue?(
    sessionId: string,
    text: string | null,
    options?: { by?: string | null; images?: readonly Image[] },
  ): Promise<string>
  /** Takes back `by`'s unread message `messageId` as `by`, who must be the session's approver (`approverOf`): 403
   *  forbidden for anyone else, 404 not_found for no such unread message of `by`'s, 409 already_read and 409
   *  already_withdrawn; the chat harness implements it. */
  withdraw?(sessionId: string, messageId: string, options: { by: string }): Promise<void>
  /** Moves `by`'s unread message `messageId` to steer the running reply (`steer`) or to wait for the next turn
   *  (`queue`), as `by`, who must be the session's approver; refused as `withdraw` is, and a send there that fails
   *  is a reply that says why, and gives the text back when the message went back nowhere. The chat harness
   *  implements it. */
  setDelivery?(
    sessionId: string,
    messageId: string,
    delivery: "steer" | "queue",
    options: { by: string },
  ): Promise<DeliveryReply>
  /** The `k`th image of `by`'s message `messageId`, unread, read or taken back: 404 not_found for no such session,
   *  message of `by`'s or image, and 404 media_gone once its file is gone. The chat harness implements it. */
  file?(sessionId: string, messageId: string, k: number, options: { by: string }): Promise<Attachment>
  /** The background calls of the session's run still open: the commands and Codex or Claude Code turns its employee
   *  left running while the reply went on. 404 not_found, 409 not_live for a session with no live run, 422
   *  not_supported for a Codex or Claude Code session. The chat harness implements it. */
  backgroundCalls?(sessionId: string): Promise<BackgroundCall[]>
  /** Ctrl+X Ctrl+K: cancels the background calls of the session's run still open that `handles` names (every one when
   *  null or left out), as `by` (the owner when null), who must be one of its people (`checkPeople`: 403
   *  `not_your_chat`, or `forbidden` for a thread), and resolves with how many it cancelled. A named call that ended
   *  meanwhile, or isn't the run's, is skipped. Their work stops, the employee reads Yian's quiet note of each at its
   *  next model call, and the reply goes on. Refused as `backgroundCalls` is. The chat harness implements it. */
  cancelBackground?(
    sessionId: string,
    options: { by: string | null; handles?: readonly string[] | null },
  ): Promise<{ cancelled: number }>
  /** Ends the session, interrupting a busy reply first; ending one already ending is a no-op. `by`, when given, is the
   *  person who ends it, who must be one of its people (`checkPeople`: 403 `not_your_chat`, or `forbidden` for a
   *  thread), and is kept as who ended it; without one the office ends it. */
  end(sessionId: string, options?: { by?: string | null }): Promise<void>
  /** Continues an ended session as a new one opened by `by`. */
  continueSession(sessionId: string, options?: { by?: string | null }): Promise<SessionRecord>
  /** Sets the cost cap of the session's cap tree, its root's, as `by`, who must be the root's approver or the manager
   *  of its person (`checkRaise`): 403 forbidden for anyone else. */
  setCostCap(sessionId: string, usd: number, options: { by: string }): Promise<SessionRecord>
  /** Dismisses an ended SOP thread's result as `by`, who must be the thread's person (`approverOf`): 403 forbidden for
   *  anyone else, 409 live while it has no result, 422 not_supported for any other session. The chat harness
   *  implements it. */
  dismissResult?(sessionId: string, options: { by: string }): Promise<SessionRecord>
  /** Switches the session's connection and model for its next turn, as `by` (the opener when null), who must be one
   *  of its people (`checkPeople`: 403 `not_your_chat` or `forbidden`), in a side chat its question's addressee. */
  setModel(sessionId: string, connection: string, model: string, options?: { by?: string | null }): Promise<SessionRecord>
  /** Switches the session's mode as `by`, who must be its approver (`approverOf`); throws `HarnessError` 404
   *  not_found, 409 not_live for a session whose run has ended, 403 forbidden for anyone but the approver, and 422
   *  not_supported for a Codex session, which doesn't follow the mode yet. */
  setMode(sessionId: string, mode: SessionRecord["mode"], options?: { by?: string | null }): Promise<SessionRecord>
  /** Starts a thread of SOP `sop` with `inputs`, as a person starts it (`PersonStart`): outside a chat, or typing in a
   *  chat or thread, only the CEO or a human up the employee's chain (403 not_allowed for anyone else); and returns it
   *  as stored. Refused as a start is (`unknown_sop`, `invalid_inputs`, `refused`, 404 not_found, 409 not_live, ...).
   *  The chat harness implements it. */
  startSop?(sop: string, inputs: Record<string, unknown>, starter: PersonStart): Promise<SessionRecord>
  /** The forms of the SOPs a person may start as `starter` says (`PersonStart`, its folder aside), each as its start
   *  would load it; refused as that person's start is. The chat harness implements it. */
  sopForms?(starter: FormsFor): Promise<SopForm[]>
  /** SOP thread `sessionId`'s inboxes, as its flow declares them: 404 not_found, 422 not_supported for any other
   *  session. The chat harness implements it. */
  inboxes?(sessionId: string): Promise<ThreadInboxes>
  /** The session's rules, each with its source (the session's, its agent's or the company's), and the rules files that
   *  exist but don't load; the chat harness implements it. 404 not_found. */
  rules?(sessionId: string): Promise<RuleList>
  /** Removes a session or agent rule of the session as `by`, who must be its approver (`approverOf`): 404 not_found for
   *  no such session or rule, 403 forbidden for anyone but the approver, 409 company_rule for a company rule (only an
   *  edit of the company repo's rules.yaml changes one), 409 refused for an agent's file that doesn't load or has
   *  changes nobody committed, and company_repo_busy (409, or 503 for a stuck lock) while git can't commit; the chat
   *  harness implements it. */
  removeRule?(sessionId: string, rule: RemoveRuleRequest, options: { by: string }): Promise<void>
  /** What a client reads of the session before following its live events. */
  messages(sessionId: string): Message[] | Promise<Message[]>
  /** The newest `limit` of `messages` before the message `before` names, or the newest of all, and `next`, the id of
   *  the page's first message when older ones come before it; null when `before` names no message of the session.
   *  The chat harness implements it, reading a yian chat from its logs' ends. */
  messagesPage?(
    sessionId: string,
    limit: number,
    before: string | null,
  ): Promise<{ messages: Message[]; next: string | null } | null>
  /** Whether commands under chat `sessionId` may reach `host`, which isn't on its employee's list, asking its approver
   *  when nobody has: one answer for the chat, whichever of its sessions asks. Never rejects. The chat harness
   *  implements it. */
  askHost?(sessionId: string, host: string, wait: HostWait): Promise<HostAnswer>
  /** What memory says about its runs, for Run Logs; the chat harness implements it. */
  live?(): Live
  /** Closes each parked worker whose connection changed; the chat harness implements it. Never rejects. */
  connectionsChanged?(): Promise<void>
}

/** How a person starts an SOP thread: outside a chat (HQ's person panel, the TUI's home screen), `by` starts employee
 *  `handle`'s SOP in folder `cwd`, in `mode` (`auto` when not given); or typing in chat or thread `session`, `typedBy`
 *  starts it from its run `runId`. */
export type PersonStart =
  | { readonly by: string; readonly handle: string; readonly cwd: string; readonly mode?: SessionRecord["mode"] }
  | { readonly session: string; readonly runId: string; readonly typedBy: string }

/** Whose SOPs' forms a person reads: as `PersonStart`, with no folder, which a form doesn't depend on. */
export type FormsFor =
  | { readonly by: string; readonly handle: string }
  | { readonly session: string; readonly runId: string; readonly typedBy: string }

/** Who answers for `session`: approval cards, its mode and its rules. Its opener, else the company's CEO. */
export function approverOf(session: SessionRecord, ceo: string | null): string | null {
  return session.opened_by ?? ceo
}

/** `approverOf` `session`: its opener, else the CEO at its pinned commit, which `git` reads only then; null for
 *  nobody. */
export async function approverAt(git: Pick<CompanyGit, "pin">, session: SessionRecord): Promise<string | null> {
  if (session.opened_by !== null) return session.opened_by
  return approverOf(session, loadRepo(await git.pin(session.repo_commit)).company?.ceo ?? null)
}
