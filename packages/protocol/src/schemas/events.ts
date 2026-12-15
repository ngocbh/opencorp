import { z } from "zod"
import { Timestamp, Ulid } from "./common"

/** A metadata change, written to the outbox. */
export const Event = z.strictObject({
  id: Ulid,
  type: z.enum([
    "work_item.created", "work_item.updated", "comment.created",
    "session.created", "session.updated",
    "question.created", "question.updated",
    "profile.updated",
    "profile_proposal.created", "profile_proposal.updated",
    "company.updated", "run.updated",
  ]),
  at: Timestamp,
  subject_id: z.string(),
  /**
   * The entity after the change; for company.updated, `{sha}` of the new company commit; for run.updated, a
   * RunUpdated.
   */
  data: z.record(z.string(), z.unknown()),
})
export type Event = z.input<typeof Event>

/**
 * Streamed content that is never stored as metadata. For part.delta, data is {message_id, part_id, text} and
 * the text is appended. For message.removed, data is a `MessageRemoved`: a message the run no longer holds, and the
 * one in its place, if any. For
 * instrument.updated, data is the whole `Instrument`; for instrument.output, an `InstrumentOutput`; for
 * instrument.removed, an `InstrumentRemoved`.
 */
export const LiveEvent = z.strictObject({
  type: z.enum([
    "message.updated", "message.removed", "part.updated", "part.delta", "instrument.updated", "instrument.output",
    "instrument.removed",
  ]),
  session_id: Ulid,
  data: z.record(z.string(), z.unknown()),
})
export type LiveEvent = z.input<typeof LiveEvent>
