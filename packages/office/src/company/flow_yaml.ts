/**
 * Reads company files and flows, and writes company files (`writeYaml`, and `appendToList` into one its owner
 * wrote), as YAML 1.2 under the rules TS yian reads flows by: the core schema (`yes`, `on` and dates are text,
 * `0755` is decimal), `<<` merge keys in PyYAML's order, repeated keys refused, and a cap on nesting and on the
 * nodes aliases expand to.
 * Company files and flows are repo content agents write, so reading is linear in the text plus the node
 * cap, never overflows the stack, and refuses bad input only with a `YamlError` whose fixed message names
 * a line, never the text: a company file can hold a password hash.
 */
import { isDeepStrictEqual } from "node:util"
import {
  type Alias,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  type Node,
  parseDocument,
  type Scalar,
  stringify,
  type YAMLMap,
} from "yaml"

/**
 * Why a YAML text can't be read: fixed text plus a line number, never the text itself (a company file
 * can hold a password hash).
 */
export class YamlError extends Error {
  override name = "YamlError"
}

/** Deepest mapping/list nesting read (yian's MAX_YAML_NESTING default). */
export const MAX_NESTING = 200

/** Most nodes a document may expand to, each alias counted as a copy and keys included (yian's MAX_YAML_NODES default). */
export const MAX_NODES = 100_000

const YAML_TAG = "tag:yaml.org,2002:"
const MERGE_TAG = YAML_TAG + "merge"
const CORE_TAGS = new Set(["str", "null", "bool", "int", "float", "map", "seq"].map((name) => YAML_TAG + name))
const TOO_DEEP = "is nested too deeply to read"
const BAD_MERGE = "has a merge key whose value isn't a mapping or a list of mappings"

/**
 * A company file's YAML as plain data (Python's yaml.safe_load, read as YAML 1.2); a tag outside the core
 * schema is an error. An integer outside `Number.isSafeInteger` reads exactly, as a bigint.
 */
export function readYaml(text: string): unknown {
  return read(text, false)
}

/** A company file's text for `value`, as `readYaml` reads it back: keys in order, long text on one line, no
 *  anchors, and a list's items at its key's indent (PyYAML's layout, so files the office writes look like the
 *  Python office's). */
export function writeYaml(value: unknown): string {
  return stringify(value, { version: "1.2", lineWidth: 0, aliasDuplicateObjects: false, indentSeq: false })
}

/**
 * A flow's YAML as plain data, merge keys expanded and each type-tagged scalar value as its text
 * ("!int 5"); for looking at a flow's shape, not checking it (yian loads and checks flows). An integer
 * outside `Number.isSafeInteger` reads exactly, as a bigint.
 */
export function readFlow(text: string): unknown {
  return read(text, true)
}

/**
 * Company file `text` with `item`, text that reads as itself in YAML, last in the list at the keys `at`, which is made
 * when its mapping lacks it: inserted in the list's own layout, with every other byte (comments, quotes, line ends) as
 * written. Null when that can't be done with nothing else the file says changed: no mapping there, a list that other
 * keys share, or a layout it doesn't know. `text` must read (`readYaml`).
 */
export function appendToList(text: string, at: readonly string[], item: string): string | null {
  const added = insertItem(text, at, item)
  if (added === null) return null
  const want = readYaml(text) as Record<string, unknown>
  const parent = at.slice(0, -1).reduce((value, key) => value[key] as Record<string, unknown>, want)
  const key = at.at(-1)!
  parent[key] = [...((parent[key] as unknown[] | undefined) ?? []), item]
  try {
    return isDeepStrictEqual(readYaml(added), want) ? added : null
  } catch (error) {
    if (error instanceof YamlError) return null
    throw error
  }
}

/** `text` with `item` inserted where the layout of the list at `at` wants it, for `appendToList` to check. */
function insertItem(text: string, at: readonly string[], item: string): string | null {
  // As `read` reads it, which keeps every offset.
  let parent: unknown = parseDocument(text.replace(/\r(?!\n)/g, "\n"), {
    version: "1.2", schema: "core", merge: false, uniqueKeys: false, prettyErrors: false,
  }).contents
  const pairOf = (key: string) =>
    isMap(parent) ? parent.items.find((pair) => isScalar(pair.key) && pair.key.value === key) : undefined
  for (const key of at.slice(0, -1)) parent = pairOf(key)?.value
  if (!isMap(parent)) return null
  const list = pairOf(at.at(-1)!)
  // What is added goes after the list's last item, or with no list, after its mapping's last value.
  const holder = list === undefined ? parent : list.value
  if (!isMap(holder) && !isSeq(holder)) return null
  const last = (isMap(holder) ? holder.items.at(-1)?.value : holder.items.at(-1)) as Node | null | undefined
  const entry = list === undefined ? `${at.at(-1)}: [${item}]` : holder.flow ? item : `- ${item}`
  const insert = (offset: number, added: string) => text.slice(0, offset) + added + text.slice(offset)
  const start = holder.range![0]
  if (!last?.range) return holder.flow ? insert(start + 1, entry) : null
  if (holder.flow) return insert(last.range[1], `, ${entry}`)
  const indent = text.slice(text.lastIndexOf("\n", start - 1) + 1, start)
  if (indent.trim() !== "") return null
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  const newline = text.indexOf("\n", last.range[1])
  return insert(newline === -1 ? text.length : newline - (eol.length - 1), `${eol}${indent}${entry}`)
}

/** Reads `text` as one YAML document; `flowTags` lets tags outside the core schema through, read as text. */
function read(text: string, flowTags: boolean): unknown {
  // eemeli/yaml breaks lines only at LF and CRLF; yian turns a lone CR into LF first, keeping offsets.
  text = text.replace(/\r(?!\n)/g, "\n")
  // eemeli's own repeated-key check scans every earlier key of a mapping per key (quadratic), so
  // `convert` checks repeats instead. `resolveKnownTags: false` keeps a YAML 1.1 type such as
  // `!!timestamp` or `!!set` a plain node with its tag and a warning, never a Date, bytes or a Set.
  // Core ints are built from their text as bigints so an int past 2^53 isn't rounded; safe ones become
  // numbers again in `scalarValue`.
  let document
  try {
    document = parseDocument(text, {
      version: "1.2",
      schema: "core",
      merge: false,
      resolveKnownTags: false,
      prettyErrors: false,
      uniqueKeys: false,
      intAsBigInt: true,
    })
  } catch (error) {
    // eemeli catches a stack overflow only while composing collections; its parser also recurses
    // once per block level a single dedent closes, and that overflow escapes as a RangeError.
    if (error instanceof RangeError) throw new YamlError(TOO_DEEP)
    throw error
  }
  // An error's `message` quotes the source line, so only its code and position are used. The
  // library's errors are not in source order.
  const error = first(document.errors)
  if (error !== undefined) {
    // eemeli reports a stack overflow it caught while composing a deep collection under this code.
    throw new YamlError(error.code === "RESOURCE_EXHAUSTION" ? TOO_DEEP : invalid(text, error.pos[0]))
  }
  if (!flowTags) {
    const outside = first(document.warnings.filter((warning) => warning.code === "TAG_RESOLVE_FAILED"))
    if (outside !== undefined) throw new YamlError(invalid(text, outside.pos[0]))
  }
  return new Reader(text, aliasTargets(text, document.contents)).convert(document.contents, 0)
}

/** The problem at the smallest position, if any. */
function first<T extends { pos: [number, number] }>(problems: T[]): T | undefined {
  let found: T | undefined
  for (const problem of problems) if (found === undefined || problem.pos[0] < found.pos[0]) found = problem
  return found
}

/** The 1-based line of offset `pos` in `text`. */
function lineOf(text: string, pos: number): number {
  let line = 1
  for (let i = text.indexOf("\n"); i !== -1 && i < pos; i = text.indexOf("\n", i + 1)) line++
  return line
}

/** The message for a text that isn't valid YAML at offset `pos`. */
function invalid(text: string, pos: number): string {
  return `isn't valid YAML (line ${lineOf(text, pos)})`
}

/**
 * Maps each alias to the latest node anchored with its name before it, as yian's
 * `composeFlowDocument` does: one pre-order walk with an explicit stack, so a deep document can't
 * overflow it. `Alias.resolve` isn't used because it walks the whole document on every call.
 */
function aliasTargets(text: string, root: Node | null): Map<Alias, Node> {
  const anchors = new Map<string, Node>()
  const targets = new Map<Alias, Node>()
  const stack: unknown[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()
    if (isAlias(node)) {
      const target = anchors.get(node.source)
      // eemeli reports nothing for an alias with no anchor before it.
      if (target === undefined) throw new YamlError(invalid(text, node.range![0]))
      targets.set(node, target)
      continue
    }
    if (!isScalar(node) && !isMap(node) && !isSeq(node)) continue
    // Registered before the children, so `&a [*a]` names its own list.
    if (node.anchor !== undefined) anchors.set(node.anchor, node)
    // Children pushed in reverse pop in source order, so an anchor is seen before the aliases after it.
    if (isSeq(node)) for (let i = node.items.length - 1; i >= 0; i--) stack.push(node.items[i])
    else if (isMap(node))
      for (let i = node.items.length - 1; i >= 0; i--) stack.push(node.items[i].value, node.items[i].key)
  }
  return targets
}

/** Says whether `key` (alias resolved) is a merge key, as yian's `isMergeKey`: an untagged plain `<<`, or any `!!merge` scalar. */
function isMergeKey(key: unknown): boolean {
  if (!isScalar(key)) return false
  return key.tag === undefined ? key.type === "PLAIN" && key.source === "<<" : key.tag === MERGE_TAG
}

/** Converts a composed document to plain data, following aliases and counting nodes and levels. */
class Reader {
  /** The collections on the current path: an alias to one of them would never end. */
  private readonly active = new Set<Node>()
  private nodes = 0

  constructor(
    private readonly text: string,
    private readonly targets: Map<Alias, Node>,
  ) {}

  /** The node `written` stands for: an alias's target, else itself. */
  private resolve(written: unknown): unknown {
    if (!isAlias(written)) return written
    // `aliasTargets` mapped every alias or threw.
    const target = this.targets.get(written)!
    if (this.active.has(target)) {
      throw new YamlError(`has an alias inside the node it names (line ${lineOf(this.text, written.range![0])})`)
    }
    return target
  }

  /** Counts one more node of the expanded document. */
  private count(): void {
    if (++this.nodes > MAX_NODES) throw new YamlError(`expands to more than ${MAX_NODES} nodes`)
  }

  /** Enters a collection one level below `level`, the level of its parent; returns its level. */
  private enter(node: Node, level: number): number {
    if (level + 1 > MAX_NESTING) throw new YamlError(TOO_DEEP)
    this.active.add(node)
    return level + 1
  }

  /** The value of `written`, a node (or a missing one) whose parent collection is at `level`. */
  convert(written: unknown, level: number): unknown {
    const node = this.resolve(written)
    this.count()
    if (isScalar(node)) return scalarValue(node)
    if (isSeq(node)) {
      const inner = this.enter(node, level)
      const items = node.items.map((item) => this.convert(item, inner))
      this.active.delete(node)
      return items
    }
    if (isMap(node)) {
      const value = this.mapping(node, this.enter(node, level))
      this.active.delete(node)
      return value
    }
    return null // a missing value: `{a}` or `? a`
  }

  /** A mapping at `level` as an object, flattened as PyYAML's `flatten_mapping`: merged sources first, then its own pairs. */
  private mapping(node: YAMLMap, level: number): Record<string, unknown> {
    const result: Record<string, unknown> = {}
    const own: { key: Scalar; value: unknown }[] = []
    const seen = new Set<unknown>()
    for (const pair of node.items) {
      const key = this.resolve(pair.key)
      if (isMergeKey(key)) {
        this.count()
        this.merge(result, pair.value, (pair.key as Node).range![0], level)
        continue
      }
      const at = (pair.key as Node | null)?.range?.[0] ?? node.range![0]
      if (!isScalar(key) || key.value === null) throw new YamlError(invalid(this.text, at))
      // Two written keys repeat when they read as one value. Yian compares key text, a stricter rule (it
      // also refuses `1` beside `"1"`); both are safe. Keys written as aliases never repeat.
      if (!isAlias(pair.key)) {
        // Int keys are bigints (intAsBigInt), so an integer-valued float key compares as one: 1 and 1.0 repeat.
        const id = typeof key.value === "number" && Number.isInteger(key.value) ? BigInt(key.value) : key.value
        if (seen.has(id)) throw new YamlError(invalid(this.text, at))
        seen.add(id)
      }
      own.push({ key, value: pair.value })
    }
    for (const { key, value } of own) {
      this.count()
      // A type-tagged key reads as its text, as yian reads it: `!str paths` is `paths`.
      const name = key.tag !== undefined && !CORE_TAGS.has(key.tag) ? key.source! : String(key.value)
      assign(result, name, this.convert(value, level))
    }
    return result
  }

  /** Assigns onto `result` the source(s) a merge key's `written` value names, a list's items in reverse. */
  private merge(result: Record<string, unknown>, written: unknown, keyAt: number, level: number): void {
    const refuse = (at: unknown) => {
      const pos = (at as Node | null)?.range?.[0] ?? keyAt
      return new YamlError(`${BAD_MERGE} (line ${lineOf(this.text, pos)})`)
    }
    // A merge value is read by its kind whatever its tag, as yian reads it.
    const value = this.resolve(written)
    let sources: unknown[]
    let inner = level
    if (isMap(value)) sources = [written]
    else if (isSeq(value)) {
      this.count()
      inner = this.enter(value, level)
      for (const item of value.items) if (!isMap(this.resolve(item))) throw refuse(item)
      sources = value.items.toReversed()
    } else throw refuse(written)
    for (const source of sources) {
      const merged = this.convert(source, inner) as Record<string, unknown>
      for (const name of Object.keys(merged)) assign(result, name, merged[name])
    }
    if (isSeq(value)) this.active.delete(value)
  }
}

/** A scalar's value: core-resolved, or its text under a type tag (`!int 5` as "!int 5"). */
function scalarValue(node: Scalar): unknown {
  const tag = node.tag
  // `!` is the non-specific tag, not a type: its scalar is text.
  if (tag === undefined || tag === "!" || CORE_TAGS.has(tag)) return exactInt(node.value)
  if (tag.startsWith(YAML_TAG)) return node.source
  return node.source ? `${tag} ${node.source}` : tag
}

/** `value` with a bigint inside `Number.isSafeInteger` as a number; any other value unchanged. */
function exactInt(value: unknown): unknown {
  return typeof value === "bigint" && Number.isSafeInteger(Number(value)) ? Number(value) : value
}

/** Sets `obj[key]` as an own property, so `__proto__` is a key, never the prototype. */
function assign(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true })
}
