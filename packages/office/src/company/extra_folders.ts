import type { PersonPermissions } from "@opencorp/protocol"

/** A folder beside the session's that a person's harness commands may read, or read and write. */
export interface ExtraFolder {
  path: string
  access: "read" | "write"
}

/** The extra folders `policy` lists, paths as written: those of `allow_read`, then those of `allow_write`. */
export function extraFolders(policy: Pick<PersonPermissions, "filesystem"> | null | undefined): ExtraFolder[] {
  const { allow_read = [], allow_write = [] } = policy?.filesystem ?? {}
  return [
    ...allow_read.map((path) => ({ path, access: "read" as const })),
    ...allow_write.map((path) => ({ path, access: "write" as const })),
  ]
}
