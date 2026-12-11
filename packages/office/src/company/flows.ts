/** Loads company flows with child flows, CODE references and tool modules confined to the repo. A flow may grant a
 *  tool module's tools to its agents: the session's gate decides each model call of them, as of any tool (a flow's
 *  own `call:` of one runs ungated, as its CODE does). */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { type ComposedFlow, loadFlow, LoadError } from "@ngocbh/yian"
import { staticNodes } from "@ngocbh/yian/run"
import { readFlow, YamlError } from "./flow_yaml.ts"

/**
 * Largest company flow file the office loads, in bytes. It equals HQ's Source view cap (`source.ts`
 * `MAX_FILE`), so every flow that runs can also be viewed; a test pins the two.
 */
export const MAX_FLOW_FILE = 1 << 20

/** `MAX_FLOW_FILE` as messages show it. */
const LIMIT = `${MAX_FLOW_FILE >> 20} MiB`

/** A host's memory class, as `loadFlow`'s `memoryTypes` takes it. */
type MemoryClass = NonNullable<NonNullable<Parameters<typeof loadFlow>[1]>["memoryTypes"]>[number]

/** A flow, or one of its `uses:` children, resolves outside the company repo. */
export class FlowOutsideRepo extends Error {
  override name = "FlowOutsideRepo"
}

/** A file the office couldn't open, `code` naming why (an errno's name, such as `EACCES`). */
export class UnopenedFile extends RangeError {
  override name = "UnopenedFile"

  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message)
  }
}

/** The reasons a file can't be opened that stay as they are until someone changes the files: it is denied, a link
 *  loops, its name is too long, or a file stands where a folder should. */
const LASTING_OPEN = new Set(["EACCES", "EPERM", "ELOOP", "ENAMETOOLONG", "ENOTDIR", "EISDIR"])

/**
 * Whether `error`, or an error it wraps (its `cause`, at any depth), is the system's fault rather than the flow's, and
 * may pass: a system error (a read that failed, say), or a file the office couldn't open for any reason but a lasting
 * one (too many open files, say). A flow that is missing, outside the repo, not a regular file or that doesn't load is
 * the flow's fault.
 */
export function readFault(error: unknown): boolean {
  const seen = new Set<unknown>()
  for (let at: unknown = error; at instanceof Error && !seen.has(at); at = at.cause) {
    seen.add(at)
    if (at instanceof UnopenedFile) return !LASTING_OPEN.has(at.code)
    if (errnoName(at) !== undefined || /^E[A-Z0-9]+$/u.test(errno(at) ?? "")) return true
  }
  return false
}

/**
 * Loads the flow at `file`; it and its `uses:` children load only from inside `root`, and their CODE
 * references and tool modules resolve only to files inside it.
 *
 * Each file loads at most once per call, however many `uses:` aliases name it. Nothing is kept between
 * calls, so a later call (lint reads the live clone) always reads the files again.
 *
 * @throws {FlowOutsideRepo} For a flow or child outside `root`.
 * @throws {LoadError} For a bad flow (a `uses:` pin its child's version doesn't match, or a child's CODE outside
 *   `root`, among them), and for a child's other problems below.
 * @throws {RangeError} For a reference cycle, a `uses:` ref with a NUL, a flow
 *   that is missing, can't be opened (an `UnopenedFile`, named by its errno only), isn't a regular file or is over
 *   `MAX_FLOW_FILE` bytes, or a flow that sets `system.paths` or whose YAML the office can't check for it.
 * @throws {TypeError} For a flow that isn't UTF-8 text.
 * @throws {Error} A system error for a read that fails after the open. `readFault` tells the errors that may pass.
 *
 * `modules`, when given, gets each tool module a loaded flow's `uses:` names, and each one Yian says its steps and
 * agents reach, in it and its child flow files, under the alias each file gives it (`UsedModule`), for lint;
 * `unread`, each `uses:` entry the office can't read as a path, and each flow whose modules Yian can't list.
 * `memoryTypes`, the host's memory classes, which the flow and each child load with (`loadFlow`'s `memoryTypes`).
 */
export async function loadConfined(
  root: string,
  file: string,
  { modules, unread, memoryTypes = [] }: {
    modules?: UsedModule[]
    unread?: UnreadUse[]
    memoryTypes?: readonly MemoryClass[]
  } = {},
): Promise<ComposedFlow> {
  try {
    const found = { modules: modules ?? [], unread: unread ?? [] }
    return await load(resolvePath(root), file, new Set(), new Map(), found, memoryTypes)
  } catch (error) {
    if (!(error instanceof LoadError)) throw error
    // yian wraps what the child resolver throws in its own LoadError.
    for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
      if (cause instanceof FlowOutsideRepo) throw cause
    }
    throw error
  }
}

/**
 * `p` made absolute with symlinks resolved, as Python's non-strict `Path.resolve()`: when `p` doesn't
 * resolve, the real path of its deepest existing ancestor joined with the rest (`..` after a symlinked
 * folder is then applied lexically).
 *
 * A dangling symlink isn't followed: its missing target counts as a missing file, where Python's `resolve()`
 * followed it and could report the target outside the repo.
 */
export function resolvePath(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch (error) {
    if (errno(error) === undefined) throw error
  }
  const abs = path.resolve(p)
  for (let candidate = abs; ; ) {
    try {
      return path.join(fs.realpathSync(candidate), path.relative(candidate, abs))
    } catch (error) {
      if (errno(error) === undefined) throw error
      const parent = path.dirname(candidate)
      if (parent === candidate) return abs
      candidate = parent
    }
  }
}

/** Whether `resolved` lies outside `root`; both resolved. A name such as `..x.yaml` inside stays inside. */
export function outsideRoot(root: string, resolved: string): boolean {
  const rel = path.relative(root, resolved)
  return rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)
}

/** A Node system error's errno code, such as `ENOENT`; undefined for anything else thrown. */
export function errno(error: unknown): string | undefined {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
  return typeof code === "string" ? code : undefined
}

/**
 * The errno name of a system error, found by its number so that Node's "Unknown system error -102" gets a
 * name too; undefined for anything else thrown.
 */
function errnoName(error: unknown): string | undefined {
  const number = error instanceof Error ? (error as NodeJS.ErrnoException).errno : undefined
  if (typeof number !== "number") return undefined
  const names = os.constants.errno as Record<string, number>
  return Object.keys(names).find((name) => names[name] === -number) ?? `errno ${-number}`
}

// Opening a socket fails rather than giving fstat a descriptor: ENXIO on Linux, EOPNOTSUPP on macOS.
const NOT_REGULAR = new Set(["ENXIO", "EOPNOTSUPP", "ENOTSUP"])

/** The flow's YAML as the office reads it (`readFlow`); undefined when the office can't read it. */
function readShape(text: string): unknown {
  try {
    return readFlow(text)
  } catch (error) {
    if (error instanceof YamlError) return undefined
    throw error
  }
}

/** A tool module a company flow's `uses:` names: the flow, repo relative, the alias and the module file's path. */
export interface UsedModule {
  readonly flow: string
  readonly alias: string
  readonly file: string
}

/** A `uses:` entry of a company flow (repo relative) the office can't read as a path (`alias`), or, with `alias`
 *  null, a flow whose tool modules Yian can't list. */
export interface UnreadUse {
  readonly flow: string
  readonly alias: string | null
}

// A tool module ref as yian reads one: a relative path to a `.ts`, `.js` or `.mjs` file, then an optional
// `:<export>`. It mirrors yian's `splitModuleRef` and its extensions, which yian doesn't export, so check it on each
// yian bump.
const MODULE_REF = /^(\.{1,2}\/[^\s:]*\.(?:ts|js|mjs))(?::.*)?$/

// The tag of a value `readFlow` read as `!include <path>`, as yian's `isIncludeTag` takes it.
const INCLUDE = /^!include\s+(\S+)$/

/** The tool modules the flow `doc`, read from folder `dir` and shown as `shown`, names in its `uses:`; a ref read
 *  with `!include <path>` is read here too, from a file inside `root`. A ref that isn't a module's is a flow's or a
 *  library's. An entry that isn't text, or is tagged otherwise (`!include(str)`, a quoted `!include`), is `unread`:
 *  Yian may still load a module from it. */
function usedModules(doc: unknown, dir: string, shown: string, root: string): { found: UsedModule[]; unread: UnreadUse[] } {
  const uses = isRecord(doc) ? doc["uses"] : undefined
  if (!isRecord(uses)) return { found: [], unread: [] }
  const found: UsedModule[] = []
  const unread: UnreadUse[] = []
  for (const [alias, value] of Object.entries(uses)) {
    if (typeof value !== "string") {
      unread.push({ flow: shown, alias })
      continue
    }
    let ref = value.trim()
    const included = INCLUDE.exec(ref)?.[1]
    if (included === undefined && ref.startsWith("!")) {
      unread.push({ flow: shown, alias })
      continue
    }
    if (included !== undefined) {
      const file = path.resolve(dir, included)
      if (outsideRoot(root, resolvePath(file))) continue // yian refuses it
      try {
        ref = fs.readFileSync(file, "utf8").trim()
      } catch {
        continue // yian fails the load
      }
    }
    const module = MODULE_REF.exec(ref)?.[1]
    if (module !== undefined) found.push({ flow: shown, alias, file: path.resolve(dir, module) })
  }
  return { found, unread }
}

/** The tool modules Yian says `flow` (shown as `shown`) reaches: each its agents grant or its steps call, in it and the
 *  flows it calls in turn, under the alias the file that names it gives it, its path the module file's real path.
 *  Null when Yian can't say; a library has no steps of its own, so none. */
function reachedModules(flow: ComposedFlow, shown: string): UsedModule[] | null {
  if (flow.library !== null) return []
  try {
    return staticNodes(flow).flatMap(([, node]) =>
      node.toolModules().map(({ alias, path: file }) => ({ flow: shown, alias, file })))
  } catch {
    return null
  }
}

/** Whether the flow `doc` sets `system.paths`, which a custom child resolver would ignore. */
function declaresSystemPaths(doc: unknown): boolean {
  const system = isRecord(doc) ? doc["system"] : undefined
  return isRecord(system) && Object.hasOwn(system, "paths")
}

/**
 * The bytes of the flow file at `resolved`, shown in messages as `shown`.
 *
 * @throws {RangeError} When it is missing, can't be opened, isn't a regular file or is over `MAX_FLOW_FILE`
 *   bytes.
 */
function readFlowBytes(resolved: string, shown: string): Buffer {
  return readCapped(resolved, shown, MAX_FLOW_FILE, `the ${LIMIT} flow size limit`)
}

/** Largest tool module file the office reads, in bytes, to compare one at two commits. */
export const MAX_MODULE_FILE = 4 << 20

/**
 * The bytes of the file at `file`, a tool module's, which must resolve inside the repo at `root` to a regular file of
 * at most `MAX_MODULE_FILE` bytes, read as a flow is (`readFlowBytes`): a FIFO can't hang the read, nor a device
 * fill memory.
 *
 * @throws {RangeError} For a file outside the repo, missing, not a regular file, over the limit or that can't be
 *   opened, named repo relative.
 */
export function readModuleBytes(root: string, file: string): Buffer {
  const top = resolvePath(root)
  const real = resolvePath(file)
  const shown = path.relative(top, real)
  if (outsideRoot(top, real)) throw new RangeError(`.../${path.basename(real)} is outside the company repo`)
  return readCapped(real, shown, MAX_MODULE_FILE, `the ${MAX_MODULE_FILE >> 20} MiB module size limit`)
}

/** The bytes of the regular file at `resolved` (shown as `shown`), at most `cap` of them (`limit` names the cap). */
function readCapped(resolved: string, shown: string, cap: number, limit: string): Buffer {
  const { O_RDONLY, O_NONBLOCK } = fs.constants
  // O_NONBLOCK so a FIFO in its place can't hang the open; fstat then refuses it.
  let fd: number
  try {
    fd = fs.openSync(resolved, O_RDONLY | O_NONBLOCK)
  } catch (error) {
    // The system error's message holds the absolute path, so it isn't kept, not even as the cause.
    const name = errnoName(error)
    if (name === undefined) throw error
    if (name === "ENOENT") throw new RangeError(`${shown} does not exist`)
    if (NOT_REGULAR.has(name)) throw new RangeError(`${shown} is not a regular file`)
    throw new UnopenedFile(`${shown} can't be opened (${name})`, name)
  }
  try {
    const stats = fs.fstatSync(fd)
    if (!stats.isFile()) throw new RangeError(`${shown} is not a regular file`)
    if (stats.size > cap) throw new RangeError(`${shown} is over ${limit}`)
    const buf = Buffer.alloc(cap + 1)
    let size = 0
    while (size < buf.length) {
      const n = fs.readSync(fd, buf, size, buf.length - size, null)
      if (n === 0) break // a short read isn't the end of the file; only 0 is
      size += n
    }
    // The file grew after the stat.
    if (size > cap) throw new RangeError(`${shown} is over ${limit}`)
    return buf.subarray(0, size)
  } finally {
    fs.closeSync(fd)
  }
}

/** Whether `value` is a plain mapping. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Loads one flow under the resolved `root`; `loading` holds the resolved paths of its ancestors, and `loaded`
 * the flows this top-level load has already finished, by resolved path, so a diamond of `uses:` loads each
 * file once rather than once per path to it.
 *
 * Sharing one loaded flow between aliases is safe: yian copies a child for each alias, holds a child it
 * gets again to the import-depth limit through the flow's `importDepth`, and checks each alias's pinned
 * version itself. Were yian to resolve aliases concurrently, the result would stay correct (each branch's
 * `loading` still catches a cycle); some files would only load twice.
 *
 * yian calls the child resolver as `(ref, version)` for `<dir>/<ref>.yaml`, and wraps anything else it
 * throws in a `LoadError` caused by it. yian ignores `system.paths` when a child resolver is given, so
 * such a flow is refused rather than loaded differently from `yian run`. yian holds a child's CODE to the
 * parent's `codeRoot`, which each load here passes anyway. Each loads with the host's `memoryTypes`.
 */
async function load(
  root: string,
  file: string,
  loading: ReadonlySet<string>,
  loaded: Map<string, ComposedFlow>,
  found: { modules: UsedModule[]; unread: UnreadUse[] },
  memoryTypes: readonly MemoryClass[],
): Promise<ComposedFlow> {
  // Resolved paths are compared, so /var -> /private/var on macOS and symlinked roots work.
  const resolved = resolvePath(file)
  const shown = path.relative(root, resolved) // messages show repo-relative paths
  if (outsideRoot(root, resolved)) throw new FlowOutsideRepo(`${shown} is outside the company repo`)
  if (loading.has(resolved)) throw new RangeError(`flow-reference cycle at ${shown}`)
  const cached = loaded.get(resolved)
  if (cached !== undefined) return cached
  const text = new TextDecoder("utf-8", { fatal: true }).decode(readFlowBytes(resolved, shown))
  const doc = readShape(text)
  if (doc !== undefined) {
    if (declaresSystemPaths(doc)) {
      throw new RangeError(`${shown}: system.paths is not supported in company flows; use a relative uses: path`)
    }
  }
  const dir = path.dirname(resolved)
  const importing = new Set([...loading, resolved])
  const childResolver = async (ref: string): Promise<ComposedFlow> => {
    if (ref.includes("\0")) throw new RangeError(`${JSON.stringify(ref)}: embedded null byte`)
    return await load(root, path.resolve(dir, ref + ".yaml"), importing, loaded, found, memoryTypes)
  }
  const options = { childResolver, sourceLabel: shown, baseDir: dir, codeRoot: root, memoryTypes }
  if (doc === undefined) {
    // The office's reader is stricter than yian's (it refuses merge cycles, which yian accepts), so a read
    // error is never taken as "no system.paths". yian reports a real syntax error with its location.
    await loadFlow(text, options)
    throw new RangeError(`${shown}: the office can't read this flow's YAML to check it for system.paths; simplify its YAML`)
  }
  const flow = await loadFlow(text, options)
  loaded.set(resolved, flow)
  const named = usedModules(doc, dir, shown, root)
  found.unread.push(...named.unread)
  // What Yian reached, children first (they loaded first), each under the first file that gave it that alias.
  const reached = reachedModules(flow, shown)
  if (reached === null) found.unread.push({ flow: shown, alias: null })
  const known = new Set(found.modules.map((module) => `${module.alias}\0${resolvePath(module.file)}`))
  for (const module of [...named.found, ...(reached ?? [])]) {
    const key = `${module.alias}\0${resolvePath(module.file)}`
    if (known.has(key)) continue
    known.add(key)
    found.modules.push(module)
  }
  return flow
}
