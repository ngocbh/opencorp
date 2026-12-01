/** What the office's memory folders in the company repo (people's profiles, SOPs' notes) share when it commits a
 *  change to one. */
import type { Applied } from "@ngocbh/yian"

/** The member a change to a FileMemory wrote: its result's `path`; null for one that didn't apply, or whose path isn't
 *  a plain member path. A replayed change's outcome comes from the memory's journal, which a person may edit, so a
 *  path with an empty, `.` or `..` segment, or a NUL, is never committed. */
export function appliedMember(applied: Applied): string | null {
  const member = applied.ok ? applied.result.path : null
  if (typeof member !== "string" || member.includes("\0")) return null
  return member.split("/").every((part) => part !== "" && part !== "." && part !== "..") ? member : null
}
