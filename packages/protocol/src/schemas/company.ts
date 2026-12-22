import { z } from "zod"
import { GitId, Handle, Id, Timestamp } from "./common"

export const CompanyDefaults = z.strictObject({
  provider_policy: z.string().default("default"),
  /** A chat's or thread's cost cap when it has none of its own; null, no cap. */
  cost_cap_usd: z.number().min(0).nullable().default(null),
  max_turns: z.int().min(1).default(500),
  profile_max_chars: z.int().min(1).default(32000),
  /** A side chat's cost cap, set as it opens; null, no cap. */
  side_chat_cost_cap_usd: z.number().min(0).nullable().default(null),
  side_seed_max_chars: z.int().min(1).default(200000),
  /** How many of one employee's SOP threads may have a run call in flight at once; a thread past it waits, queued. */
  max_sop_threads: z.int().min(1).default(8),
})
export type CompanyDefaults = z.input<typeof CompanyDefaults>

export const Company = z.strictObject({
  name: z.string().min(1),
  ceo: Handle,
  hq: z.string().nullable().default(null),
  defaults: CompanyDefaults.nullable().default(null),
  /** What every employee's sandbox holds to, beside their own `permissions`. */
  sandbox: z
    .strictObject({
      /** Paths to hide from every employee, written as `PersonPermissions`' `filesystem.deny_read`, and enforced where
       *  that is. */
      deny_read: z.array(z.string()).default(() => []),
    })
    .default(() => ({ deny_read: [] })),
})
export type Company = z.input<typeof Company>

export const PersonPermissions = z.strictObject({
  /** What the person's commands may touch on disk, beside reading the session's folder. */
  filesystem: z
    .strictObject({
      /** What they may read beside the session's folder and the listed ones: system folders only (`workspace`), or the
       *  whole machine but the hidden paths (`system`). `system` is for their terminal on macOS; elsewhere it reads as
       *  `workspace`. */
      read: z.enum(["system", "workspace"]).default("workspace"),
      /** Whether they may write the session's folder (`workspace`) or not (`none`). */
      write: z.enum(["workspace", "none"]).default("none"),
      /** Extra folders their commands may read, in every instrument: each opened as listed, whatever it holds. A path is absolute
       *  or starts with `~/`, the owner's home; the office's lint checks it. */
      allow_read: z.array(z.string()).default(() => []),
      /** Extra folders their commands may read and write, listed as `allow_read`'s are. */
      allow_write: z.array(z.string()).default(() => []),
      /** Paths to hide from them beside the built-in hidden list, whatever else is readable. A path is absolute or
       *  starts with `~/`; the office's lint checks it. Enforced on macOS in their terminal and the office's
       *  file tools, not yet in Codex or Claude Code. */
      deny_read: z.array(z.string()).default(() => []),
    })
    .default(() => ({
      read: "workspace" as const,
      write: "none" as const,
      allow_read: [],
      allow_write: [],
      deny_read: [],
    })),
  /** Whether the person's sessions reach the network: `false` none, `true` every host, or a host list, which holds
   *  their terminal through the office's proxy, and their Codex and Claude Code through each one's own (`localhost`:
   *  also bind and reach loopback; `ask`: their terminal's and Claude Code's commands that reach another public host
   *  wait while the session's approver is asked). The office's lint checks each host. */
  network: z
    .union([
      z.boolean(),
      z.strictObject({
        hosts: z.array(z.string()).default(() => []),
        localhost: z.boolean().default(false),
        ask: z.boolean().default(false),
      }),
    ])
    .default(false),
  /** The owner's MCP servers the person's Codex and Claude Code may use, by the name the owner's harness config gives
   *  each; every other server stays off. An allowed server runs as the owner, outside the person's folder fence. The
   *  office's lint checks each name. */
  mcp_servers: z.array(z.string()).default(() => []),
})
export type PersonPermissions = z.input<typeof PersonPermissions>

/** An SOP's name: lowercase letters and digits, with single `-` or `_` between them, at most 64 characters. It names
 *  the SOP's notes, `sops/<name>/memory/` in the company repo, so it is a plain folder name. */
export const SopName = z.string().max(64).regex(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/u)
export type SopName = z.input<typeof SopName>

/** An SOP a person may run: its flow, relative to the person's folder, and its name, the flow file's stem when null
 *  (`sopName`). A flow file that is a filling is named by its id, which the office's loader fills in. */
export const Sop = z.strictObject({
  flow: z.string(),
  name: SopName.nullable().default(null),
})
export type Sop = z.input<typeof Sop>

export const Routine = z.strictObject({
  name: z.string(),
  flow: z.string(),
  trigger: z.record(z.string(), z.unknown()).nullable().default(null),
})
export type Routine = z.input<typeof Routine>

export const AssetTool = z.strictObject({
  risk: z.enum(["normal", "gated"]).default("normal"),
})
export type AssetTool = z.input<typeof AssetTool>

export const Grant = z.strictObject({
  /** A person's handle, or group:<group id>. */
  who: z.string().regex(/^(?:group:(?:[0-9A-HJKMNP-TV-Z]{26}|[a-z0-9](?:-?[a-z0-9])*)|[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?)$/u),
  can: z.array(z.string()).min(1),
  where: z.record(z.string(), z.array(z.unknown())).nullable().default(null),
})
export type Grant = z.input<typeof Grant>

export const Asset = z.strictObject({
  id: Id,
  kind: z.string(),
  tools: z.record(z.string(), AssetTool).default(() => ({})),
  grants: z.array(Grant).default(() => []),
  secrets: z.array(z.string()).default(() => []),
})
export type Asset = z.input<typeof Asset>

export const RepoIssue = z.strictObject({
  path: z.string(),
  code: z.string(),
  message: z.string(),
  severity: z.enum(["error", "warning"]).default("error"),
})
export type RepoIssue = z.input<typeof RepoIssue>

/** A commit of the office's clone of the company repo. */
export const CommitInfo = z.strictObject({
  id: GitId,
  /** The first line of the commit message. */
  subject: z.string(),
  /** The author's name, never their email. */
  author: z.string(),
  time: Timestamp,
})
export type CommitInfo = z.input<typeof CommitInfo>

/** An entry (file, folder, symlink or submodule) of the company repo at one commit. */
export const CompanyTreeEntry = z.strictObject({
  /** Repo-relative and /-separated, with no leading or trailing /. */
  path: z.string().regex(/^[^\/]+(?:\/[^\/]+)*$/u),
  type: z.enum(["file", "folder", "symlink", "submodule"]),
  /** The blob's size in bytes for a file or symlink; null for a folder or submodule. */
  size: z.int().min(0).nullable().default(null),
})
export type CompanyTreeEntry = z.input<typeof CompanyTreeEntry>

/** The company repo's files at HEAD of the office's clone, as GET /api/company/tree serves it. */
export const CompanyTree = z.strictObject({
  commit: CommitInfo,
  /** At most 5,000, taken breadth-first: by depth, then name. */
  entries: z.array(CompanyTreeEntry),
  /** True when entries past the cap were left out. */
  truncated: z.boolean(),
  /** Paths left out because they aren't valid UTF-8 or have a `.` or `..` segment; they can't be read. */
  skipped: z.int().min(0),
})
export type CompanyTree = z.input<typeof CompanyTree>

/**
 * One file of the company repo at a served commit, as GET /api/company/file serves it. Errors come as an
 * ApiError: a malformed path gets 400 bad_path; a path that isn't in that commit's listing, or is a folder,
 * gets 404 no_file; 409 stale_commit means `at` isn't one of the last 8 HEADs the office served, so refetch
 * the tree.
 */
export const CompanyFile = z.strictObject({
  /** Repo-relative and /-separated, with no leading or trailing /. */
  path: z.string().regex(/^[^\/]+(?:\/[^\/]+)*$/u),
  commit: GitId,
  /**
   * What the response holds: text in `text`, a symlink's target in `target`; nothing for the others. The
   * office no longer sends `hidden` (kept for compatibility; clients ignore it).
   */
  content: z.enum(["text", "binary", "too_large", "hidden", "symlink", "submodule"]),
  /** The file's text as stored, when content is text; else null. */
  text: z.string().nullable().default(null),
  /** Where the symlink points, shown and never followed, when content is symlink; else null. */
  target: z.string().nullable().default(null),
  /** Always null: the office no longer hides files. Kept for compatibility; clients ignore it. */
  reason: z.string().nullable().default(null),
  /** Always false: the office no longer rewrites files. Kept for compatibility; clients ignore it. */
  rewritten: z.boolean().default(false),
})
export type CompanyFile = z.input<typeof CompanyFile>
