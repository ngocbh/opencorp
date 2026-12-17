/** Loads company flows with child flows, CODE references and tool modules confined to the repo. A flow may grant a
 *  tool module's tools to its agents: the session's gate decides each model call of them, as of any tool (a flow's
 *  own `call:` of one runs ungated, as its CODE does). */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { type ComposedFlow, FLOW_TEMPLATE, inspectTemplate, loadFlow, LoadError } from "@ngocbh/yian"
import { staticNodes } from "@ngocbh/yian/run"
import { readFlow, YamlError } from "./flow_yaml.ts"

/**
 * Largest company flow file the office loads, in bytes. It equals HQ's Source view cap (`source.ts`
 * `MAX_FILE`), so every flow that runs can also be viewed; a test pins the two.
 */
export const MAX_FLOW_FILE = 1 << 20

/** `MAX_FLOW_FILE` as messages show it. */
const LIMIT = `${MAX_FLOW_FILE >> 20} MiB`

/** What every flow of one load is loaded with: the host's memory classes, and the environment for its `YIAN_*`
 *  values. Yian refuses to start a run on a flow when it, or a child given to it, was loaded under other values. */
type LoadOptions = Required<Pick<NonNullable<Parameters<typeof loadFlow>[1]>, "memoryTypes" | "env">>

/** No `YIAN_*` values: those of the process that looks at a flow never change what the flow means. */
const NO_ENV = () => undefined

/** The name Yian's run records give a flow's text that has none. */
const UNNAMED = "<flow>"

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
 * references and tool modules resolve only to files inside it. A child's ref resolves from the folder Yian names,
 * that of the file that wrote it: a flow template's `uses:`, even when a filling fills it, from the template's folder.
 *
 * Each file loads at most once per call, however many `uses:` aliases name it. Nothing is kept between
 * calls, so a later call (lint reads the live clone) always reads the files again.
 *
 * @throws {FlowOutsideRepo} For a flow or child outside `root`.
 * @throws {LoadError} For a bad flow (a `uses:` pin its child's version doesn't match, or a child's CODE outside
 *   `root`, among them), and for a child's other problems below.
 * @throws {RangeError} For a reference cycle, a `uses:` ref with a NUL, a flow
 *   that is missing, can't be opened (an `UnopenedFile`, named by its errno only), isn't a regular file, is over
 *   `MAX_FLOW_FILE` bytes or has the real name `<flow>`, or a flow that sets `system.paths` or whose YAML the office
 *   can't check for it.
 * @throws {TypeError} For a flow that isn't UTF-8 text.
 * @throws {Error} A system error for a read that fails after the open. `readFault` tells the errors that may pass.
 *
 * `modules`, when given, gets each tool module a loaded flow's `uses:` names, and each one Yian says its steps and
 * agents reach, in it and its child flow files, under the alias each file gives it (`UsedModule`), for lint;
 * `unread`, each `uses:` entry the office can't read as a path, and each flow whose modules Yian can't list; `files`,
 * the path from `root` of each flow file the load came to, this one's first, also when it then fails.
 * `memoryTypes`, the host's memory classes, and `env`, whose `YIAN_*` values count (none unless given), are what the
 * flow and each child load with (`loadFlow`'s). A caller that runs the flow passes the `env` it runs it with.
 */
export async function loadConfined(
  root: string,
  file: string,
  { modules, unread, files, memoryTypes = [], env = NO_ENV }: {
    modules?: UsedModule[]
    unread?: UnreadUse[]
    files?: string[]
  } & Partial<LoadOptions> = {},
): Promise<ComposedFlow> {
  try {
    const found = { modules: modules ?? [], unread: unread ?? [], files: files ?? [] }
    return await load(resolvePath(root), file, new Set(), new Map(), found, { memoryTypes, env })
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

/** The repo path of file `file`, read from folder `root`: its real path from `root`'s, so every link, and every spelling
 *  where the file system ignores case, of one file gives one path. Null for what is no file inside `root`. */
export function repoFile(root: string, file: string): string | null {
  try {
    const [top, real] = [fs.realpathSync.native(root), fs.realpathSync.native(path.resolve(root, file))]
    return outsideRoot(top, real) || !fs.statSync(real).isFile() ? null : path.relative(top, real)
  } catch {
    return null
  }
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

/** The prefix of a filling's `template:` ref among the refs Yian records of a flow file (`FlowSourceFile.refs`). */
const TEMPLATE_REF = "template:"

/** The keys in `flow.source` of the files `flow` is written in: its root file, then the template each fills in turn, the
 *  last one filling none. None when it has no source, or its chain of fillings doesn't end. */
function writtenKeys(flow: ComposedFlow): string[] {
  const source = flow.source
  if (source === null) return []
  const keys = [source.root]
  while (keys.length <= Object.keys(source.files).length) {
    const refs = source.files[keys.at(-1)!]?.refs ?? {}
    const ref = Object.keys(refs).find((name) => name.startsWith(TEMPLATE_REF))
    if (ref === undefined) return keys
    keys.push(refs[ref]!)
  }
  return []
}

/** The key in `flow.source` of the flow template at the end of `flow`'s chain of fillings, or null when `flow` is no
 *  filling (its root file names no `template:`) or has no source. */
function templateKey(flow: ComposedFlow): string | null {
  const keys = writtenKeys(flow)
  return keys.length > 1 ? keys.at(-1)! : null
}

/** The files `flow`, loaded from inside `root`, is written in, by repo path (`repoFile`): its own, and for a filling
 *  each flow template it fills in turn; null for one that can't be told. */
export function writtenFiles(flow: ComposedFlow, root: string): (string | null)[] {
  const keys = writtenKeys(flow)
  return keys.length === 0 ? [null] : keys.map((key) => repoFile(root, path.resolve(flow.source!.dir, key)))
}

/** The id of `flow` when it is a filling, a flow file that fills a flow template's holes, which Yian loaded as the
 *  filled flow: the outermost filling's, which the filled flow takes. Null for any other flow. */
export function fillingIdOf(flow: ComposedFlow): string | null {
  return templateKey(flow) !== null ? flow.compiled.flowId : null
}

/**
 * The tool modules the flow template of filling `flow` names in its `uses:`, holes filled, as Yian reads the filled top
 * level (`inspectTemplate`): each entry resolved from the flow template's folder, as Yian resolves it, under the alias
 * it has there, shown as the flow template's repo path from `root`; an entry the flow template reads with `!include`
 * is read from the file Yian recorded. An entry that isn't text is `unread`. None for a flow that is no filling.
 */
async function templateModules(
  flow: ComposedFlow,
  root: string,
): Promise<{ found: UsedModule[]; unread: UnreadUse[] }> {
  const key = templateKey(flow)
  const source = flow.source
  if (key === null || source === null) return { found: [], unread: [] }
  const file = path.resolve(source.dir, key)
  const shown = path.relative(root, resolvePath(file))
  const refs = source.files[key]?.refs ?? {}
  const top = (await inspectTemplate(source, { env: NO_ENV })).value
  const uses = isRecord(top) ? top.uses : undefined
  if (!isRecord(uses)) return { found: [], unread: [] }
  const found: UsedModule[] = []
  const unread: UnreadUse[] = []
  for (const [alias, value] of Object.entries(uses)) {
    if (typeof value !== "string") {
      unread.push({ flow: shown, alias })
      continue
    }
    const included = refs[`include:${value}`]
    const ref = included === undefined ? value.trim() : (source.files[included]?.text ?? "").trim()
    const module = MODULE_REF.exec(ref)?.[1]
    if (module !== undefined) found.push({ flow: shown, alias, file: path.resolve(path.dirname(file), module) })
  }
  return { found, unread }
}

/**
 * The holes the flow file at `file`, in the repo at `root`, leaves open when `error`, what loading it threw, is Yian's
 * refusal to load a flow template (`openHoles`); none for any other error. Yian refuses a flow that calls a flow
 * template with the same code, so a flow with no hole of its own is no flow template, and its load error stands.
 */
export async function templateHoles(error: unknown, root: string, file: string): Promise<string[]> {
  if (!(error instanceof LoadError) || error.diagnostic.code !== FLOW_TEMPLATE) return []
  return await openHoles(root, file).catch(() => [])
}

/**
 * The holes the flow file at `file`, in the repo at `root`, leaves open, by name, in the order they first appear, as
 * Yian's `inspectTemplate` reads it and its chain of fillings: none for a flow with none. Read as `loadConfined`
 * reads the file.
 *
 * @throws What the read or Yian's inspect throws: the file can't be read, or its chain doesn't hold together.
 */
async function openHoles(root: string, file: string): Promise<string[]> {
  const top = resolvePath(root)
  const resolved = resolvePath(file)
  const shown = path.relative(top, resolved)
  if (outsideRoot(top, resolved)) throw new FlowOutsideRepo(`${shown} is outside the company repo`)
  const text = new TextDecoder("utf-8", { fatal: true }).decode(readFlowBytes(resolved, shown))
  const options = { sourceLabel: shown, baseDir: path.dirname(resolved), codeRoot: top, env: NO_ENV }
  const report = await inspectTemplate(text, options)
  return report.holes.filter((hole) => hole.filledBy === null).map((hole) => hole.name)
}

/**
 * The id of the filling at `file`, a flow file in the repo at `root`, read as `loadConfined` reads it: its `id:`, when
 * it names a flow template (`template:`); null for a flow, and for a file outside the repo, one that can't be read and
 * one that doesn't parse, which lint reports. Read without loading, so a repo's loader can name an SOP by it.
 */
export function fillingId(root: string, file: string): string | null {
  const top = resolvePath(root)
  const resolved = resolvePath(file)
  if (outsideRoot(top, resolved)) return null
  let doc: unknown
  try {
    const bytes = readFlowBytes(resolved, path.relative(top, resolved))
    doc = readShape(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch {
    return null
  }
  if (!isRecord(doc) || !Object.hasOwn(doc, "template")) return null
  return typeof doc.id === "string" ? doc.id : null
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
export function readFlowBytes(resolved: string, shown: string): Buffer {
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
 * parent's `codeRoot`, which each load here passes anyway. Each loads with the same `given`.
 */
async function load(
  root: string,
  file: string,
  loading: ReadonlySet<string>,
  loaded: Map<string, ComposedFlow>,
  found: { modules: UsedModule[]; unread: UnreadUse[]; files: string[] },
  given: LoadOptions,
): Promise<ComposedFlow> {
  // Resolved paths are compared, so /var -> /private/var on macOS and symlinked roots work.
  const resolved = resolvePath(file)
  const shown = path.relative(root, resolved) // messages show repo-relative paths
  if (outsideRoot(root, resolved)) throw new FlowOutsideRepo(`${shown} is outside the company repo`)
  // Yian refuses the other names it keeps itself; this one it takes for a text without a name.
  if (path.basename(resolved) === UNNAMED) throw new RangeError(`"${UNNAMED}" is a name yian reserves; rename the file`)
  if (loading.has(resolved)) throw new RangeError(`flow-reference cycle at ${shown}`)
  const cached = loaded.get(resolved)
  if (cached !== undefined) return cached
  found.files.push(shown)
  const text = new TextDecoder("utf-8", { fatal: true }).decode(readFlowBytes(resolved, shown))
  const doc = readShape(text)
  if (doc !== undefined) {
    if (declaresSystemPaths(doc)) {
      throw new RangeError(`${shown}: system.paths is not supported in company flows; use a relative uses: path`)
    }
  }
  const dir = path.dirname(resolved)
  const importing = new Set([...loading, resolved])
  // Yian says which folder a ref resolves against: the flow template's, for a filling's `uses:`.
  const childResolver = async (ref: string, _version: string | null, from: string): Promise<ComposedFlow> => {
    if (ref.includes("\0")) throw new RangeError(`${JSON.stringify(ref)}: embedded null byte`)
    return await load(root, path.resolve(from, ref + ".yaml"), importing, loaded, found, given)
  }
  const options = { childResolver, sourceLabel: shown, baseDir: dir, codeRoot: root, ...given }
  if (doc === undefined) {
    // The office's reader is stricter than yian's (it refuses merge cycles, which yian accepts), so a read
    // error is never taken as "no system.paths". yian reports a real syntax error with its location.
    await loadFlow(text, options)
    throw new RangeError(`${shown}: the office can't read this flow's YAML to check it for system.paths; simplify its YAML`)
  }
  const flow = await loadFlow(text, options)
  loaded.set(resolved, flow)
  const own = usedModules(doc, dir, shown, root)
  // A filling names no modules itself: its flow template's `uses:` does, holes filled.
  const templated = await templateModules(flow, root)
  const named = { found: [...own.found, ...templated.found], unread: [...own.unread, ...templated.unread] }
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
