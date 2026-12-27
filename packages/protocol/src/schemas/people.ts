import { z } from "zod"
import { DeviceName, GitId, Handle, Id, PasswordHash, Timestamp, TokenHash } from "./common"
import { PersonPermissions, RepoIssue, Routine, Sop } from "./company"

/** A device a human uses opencorp from: requests carrying the token whose hash this is act as that person. */
export const Device = z.strictObject({
  name: DeviceName,
  token_sha256: TokenHash,
})
export type Device = z.input<typeof Device>

export const Person = z.strictObject({
  handle: Handle,
  name: z.string().min(1),
  kind: z.enum(["human", "agent"]),
  title: z.string(),
  manager: Handle.nullable(),
  groups: z.array(Id).default(() => []),
  home_office: z.string().nullable().default(null),
  main: z.string().nullable().default(null),
  sops: z.array(Sop).default(() => []),
  skills: z.array(z.string()).default(() => []),
  /** The harnesses this person's chats may run on: `yian` (their own chat, on the Yian engine), `codex` and
   *  `claude`. Empty means `yian` alone. `github` is no harness: it lets the person use GitHub with the owner's
   *  account, through the `github` tool. Nor is `browser`: it gives the person's Codex and Claude Code sessions a
   *  browser the office runs, held to the person's `permissions`. macOS only. */
  tools: z.array(z.enum(["yian", "codex", "claude", "github", "browser"])).default(() => []),
  permissions: PersonPermissions.nullable().default(null),
  routines: z.array(Routine).default(() => []),
  provider_policy: z.string().default("default"),
  /** The devices this human uses opencorp from, each with a unique name. */
  devices: z.array(Device).default(() => []),
  /** The hash of the password this human logs in a new device with; null for none. */
  password_hash: PasswordHash.nullable().default(null),
  /**
   * A model id as a connection lists it, e.g. `gpt-5.5`, or `openai/gpt-4o` on OpenRouter. Each office starts
   * the agent's chats on the first of its connections that offers it (the default first, then the others by
   * name). If none does, it uses its default and says so in the chat.
   */
  model: z.string().nullable().default(null),
})
export type Person = z.input<typeof Person>

export const Group = z.strictObject({
  id: Id,
  name: z.string().min(1),
  parent: Id.nullable().default(null),
  head: Handle.nullable().default(null),
})
export type Group = z.input<typeof Group>

/**
 * Text of one line: trimmed, then 1 to `max` UTF-16 code units, with no control character (C0, DEL, C1), lone
 * surrogate or Unicode line or paragraph separator. Format characters such as an emoji's zero-width joiner pass here;
 * the office's lint refuses one in a name outside an emoji that Unicode recommends.
 */
function oneLineText(max: number) {
  return z.string().trim().min(1).max(max).regex(/^[^\p{Cc}\p{Cs}\u2028\u2029]*$/u)
}

/** The body of POST /people: the new agent's name (at most 100 code units) and title (at most 200), each one
 *  line of text, its handle and its manager; `confirm` commits the preview. */
export const HireRequest = z.strictObject({
  name: oneLineText(100),
  handle: Handle,
  title: oneLineText(200),
  manager: Handle,
  confirm: z.boolean().default(false),
})
export type HireRequest = z.input<typeof HireRequest>

export const HireResponse = z.strictObject({
  person: Person,
  diff: z.string(),
  issues: z.array(RepoIssue),
  commit: GitId.nullable(),
})
export type HireResponse = z.input<typeof HireResponse>

/** The body of POST /people/{handle}/devices. */
export const AddDeviceRequest = z.strictObject({
  name: DeviceName,
  token_sha256: TokenHash,
})
export type AddDeviceRequest = z.input<typeof AddDeviceRequest>

/**
 * The body of POST /login: a human's handle and password, and the device to add to their devices once they
 * check out.
 */
export const LoginRequest = z.strictObject({
  handle: Handle,
  password: z.string().min(1),
  device: DeviceName,
  token_sha256: TokenHash,
})
export type LoginRequest = z.input<typeof LoginRequest>

/** The body of PUT /people/{handle}/password: the new password, which the office stores only as a hash. */
export const SetPasswordRequest = z.strictObject({
  password: z.string().min(8),
})
export type SetPasswordRequest = z.input<typeof SetPasswordRequest>

/** The reply of GET /office on the office socket (never on HQ): the running daemon's process id, OpenCorp
 *  home, start time, release version, pinned programs, workspace guards and the source its binary was built from,
 *  for `doctor` and `stop`. Needs a device token once tokens are enforced. */
export const OfficeInfo = z.strictObject({
  pid: z.int().min(1),
  home: z.string().min(1),
  started_at: Timestamp,
  version: z.string().min(1),
  /** Each program the office runs, by name, as the absolute path it found on its PATH at start; a program it
   *  didn't find is absent. */
  tools: z.record(z.string(), z.string()),
  /** What the office refuses a workspace for: its install folders, the programs it runs (found paths and
   *  realpaths) and its PATH entries. */
  guards: z.strictObject({
    install: z.array(z.string()),
    tools: z.array(z.string()),
    path: z.array(z.string()),
  }),
  /** The newest modification time (ms) of the source in the checkout the office's binary was built from, as the
   *  build stamped it; null when the office runs its source on Bun. */
  built_from: z.number().nullable().default(null),
})
export type OfficeInfo = z.input<typeof OfficeInfo>
