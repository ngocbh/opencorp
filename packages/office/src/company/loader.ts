/** Load a company repo's working tree into validated protocol models. */
import fs from "node:fs"
import path from "node:path"
import {
  Asset as AssetSchema,
  Company as CompanySchema,
  Group as GroupSchema,
  Person as PersonSchema,
  SopName,
} from "@opencorp/protocol"
import type { z } from "zod"
import { fillingId } from "./flows.ts"
import { parseFile, renamedInPerson, type RepoIssue, repoIssue } from "./issues.ts"
import { reservedHandle, reservedPerson } from "./naming.ts"

type Company = z.output<typeof CompanySchema>
type Person = z.output<typeof PersonSchema>
type Group = z.output<typeof GroupSchema>
type Asset = z.output<typeof AssetSchema>

/** One company repo checkout, parsed: people by handle, groups and assets by id. Files that fail to
 *  parse are in `errors`. */
export interface CompanyRepo {
  readonly root: string
  readonly company: Company | null
  readonly people: ReadonlyMap<string, Person>
  readonly groups: ReadonlyMap<string, Group>
  readonly assets: ReadonlyMap<string, Asset>
  readonly errors: readonly RepoIssue[]
}

/** The names in repo folder `rel`, sorted; none if it's missing or a file, and an unreadable folder is recorded in
 *  `errors`. */
function list(root: string, rel: string, errors: RepoIssue[]): string[] {
  try {
    return fs.readdirSync(path.join(root, rel)).sort()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // The OS error's message quotes the absolute path, so only fixed text and the code leave.
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      errors.push(repoIssue(rel, "repo.unreadable", `can't be listed (${code ?? "error"})`))
    }
    return []
  }
}

/** The file at repo path `rel` parsed by `schema` (`refuse` as `parseFile` takes it); a problem is recorded in `errors`
 *  and gives null. */
function parse<S extends z.ZodObject>(
  root: string,
  rel: string,
  schema: S,
  errors: RepoIssue[],
  refuse?: (doc: Record<string, unknown>) => string | null,
): z.output<S> | null {
  let data: Uint8Array
  try {
    data = fs.readFileSync(path.join(root, rel))
  } catch (error) {
    // The OS error's message quotes the absolute path, so only fixed text leaves.
    const missing = rel === "company.yaml" && (error as NodeJS.ErrnoException).code === "ENOENT"
    errors.push(repoIssue(rel, "repo.unreadable", missing ? "company.yaml is missing" : "can't be read"))
    return null
  }
  return parseFile(rel, data, schema, errors, refuse)
}

/** Each `<folder>/<id>.yaml` under `root` parsed by `schema`, by id; problems go to `errors`. */
function byId<S extends typeof GroupSchema | typeof AssetSchema>(
  root: string,
  folder: string,
  schema: S,
  errors: RepoIssue[],
): Map<string, z.output<S>> {
  const items = new Map<string, z.output<S>>()
  for (const name of list(root, folder, errors).filter((name) => name.endsWith(".yaml"))) {
    const rel = `${folder}/${name}`
    const stem = name.slice(0, -".yaml".length)
    const item = parse(root, rel, schema, errors)
    if (item === null) continue
    if (item.id !== stem) {
      errors.push(repoIssue(rel, "repo.file_mismatch",
        `id ${JSON.stringify(item.id)} must match its file name ${JSON.stringify(stem)}`))
    } else {
      items.set(item.id, item)
    }
  }
  return items
}

/** SOP entry `sop` of `handle`'s, in the repo at `root`, named by its filling's id when it names none and its flow
 *  file is a filling whose id is an SOP name (`fillingId`): a filling's id is its SOP's name. Lint refuses the rest. */
function namedSop(root: string, handle: string, sop: Person["sops"][number]): Person["sops"][number] {
  if (sop.name !== null || sop.flow.includes("\0")) return sop
  const id = fillingId(root, path.resolve(root, "people", handle, sop.flow))
  return id !== null && SopName.safeParse(id).success ? { ...sop, name: id } : sop
}

/** Parses `company.yaml`, people, groups and assets under `root`. */
export function loadRepo(root: string): CompanyRepo {
  try {
    root = fs.realpathSync(root)
  } catch {
    root = path.resolve(root)
  }
  const errors: RepoIssue[] = []
  const company = parse(root, "company.yaml", CompanySchema, errors)
  const people = new Map<string, Person>()
  for (const folder of list(root, "people", errors)) {
    // A listing matches the name exactly where a lookup may ignore case (macOS), as the glob and git do. It
    // follows a symlinked folder, gives nothing for a file and keeps a dangling person.yaml link.
    if (!list(root, `people/${folder}`, errors).includes("person.yaml")) continue
    const rel = `people/${folder}/person.yaml`
    if (reservedHandle(folder)) {
      errors.push(repoIssue(rel, "person.reserved_handle", reservedPerson(folder)))
      continue
    }
    const person = parse(root, rel, PersonSchema, errors, renamedInPerson)
    if (person === null) continue
    if (person.handle !== folder) {
      errors.push(repoIssue(rel, "person.dir_mismatch",
        `handle ${JSON.stringify(person.handle)} must match its directory ${JSON.stringify(folder)}`))
    } else {
      people.set(person.handle, { ...person, sops: person.sops.map((sop) => namedSop(root, folder, sop)) })
    }
  }
  const groups = byId(root, "groups", GroupSchema, errors)
  const assets = byId(root, "assets", AssetSchema, errors)
  return { root, company, people, groups, assets, errors }
}

/** The repo path of `handle`'s profile: the index file of their memory folder, `people/<handle>/memory/`, which
 *  holds only memory, never `person.yaml`. */
export function profilePath(handle: string): string {
  return `people/${handle}/memory/profile.md`
}

/** Whether `issues` has one for `handle`'s person file. Only the exact `people/<handle>/person.yaml` path counts. */
export function personFileBroken(issues: readonly { path: string }[], handle: string): boolean {
  // Matched against paths from the folder listing, so a handle with a slash or dots never matches.
  const rel = `people/${handle}/person.yaml`
  return issues.some((issue) => issue.path === rel)
}

/** Whether `handle` is gone from `repo`'s people: no `people/<handle>/person.yaml` there. A person whose file or
 *  folder is there but doesn't load (a typo, or a folder named in other case) isn't gone, nor is anyone when `people/`
 *  can't be listed or lists no one at all (a company always has its CEO). */
export function personRemoved(repo: CompanyRepo, handle: string): boolean {
  if (repo.people.has(handle) || repo.people.size === 0) return false
  const theirs = handle.toLowerCase()
  return !repo.errors.some(({ path: rel }) => {
    if (rel === "people") return true
    const [top, folder, file, ...rest] = rel.split("/")
    const person = rest.length === 0 && (file === undefined || file === "person.yaml")
    return top === "people" && person && folder?.toLowerCase() === theirs
  })
}

/** The 404 text for a person `handle` whose person.yaml doesn't load. The issue's message stays out, so it points to
 *  `opencorp doctor`. */
export function doesntLoad(handle: string): string {
  return `@${handle}'s person.yaml doesn't load; run \`opencorp doctor\``
}

/** Why `repo` has no person `handle`, for a 404: their person.yaml doesn't load, or there is no such person. */
export function missingPerson(repo: CompanyRepo, handle: string): string {
  return personFileBroken(repo.errors, handle) ? doesntLoad(handle) : `no person ${handle}`
}
