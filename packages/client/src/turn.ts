// The label a client shows for a session's status, and what its Esc says the view showed.
import type { InterruptRequest, Message, Session } from "@opencorp/protocol"

/** What a session's status says: a waiting one names who must act (`waiting on @ann, @lead`), after `cost cap
 * reached` while its cap holds it. */
export function statusLabel(session: Session): string {
  if (session.status !== "waiting") return session.status
  const who = (session.waiting_on ?? []).map((h) => `@${h}`).join(", ")
  const on = who ? `waiting on ${who}` : "waiting"
  return session.capped ? `cost cap reached, ${on}` : on
}

/** What an Esc (or a card's stop) says its view showed (`InterruptRequest`): the newest of `messages`, the session's
 *  transcript as the view shows it, that isn't unread, since an unread message's turn hasn't started there; none when
 *  it shows none. The newest by id, which sorts in log order (a run id is a ULID, a seq padded), wherever the view
 *  places it. The office then leaves alone a turn that started after the one the view showed, unless the person's own
 *  message started it. */
export function escFence(messages: readonly Pick<Message, "id" | "unread">[]): InterruptRequest {
  let seen: string | null = null
  for (const message of messages) if (!message.unread && (seen === null || message.id > seen)) seen = message.id
  return { seen }
}
