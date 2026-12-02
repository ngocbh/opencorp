/** JSON Schemas whose `$ref`s point into their own `$defs`: the entries a schema reaches, and a schema's `$defs` moved
 *  under new keys, so several schemas can share one root's `$defs`. */

type Json = Record<string, unknown>

/** Where a schema's `$ref` points into its own `$defs`. */
const DEFS = "#/$defs/"

/** `schema`, less any `$defs` of its own, with the entries of `defs` it reaches, directly or through each other, as its
 *  `$defs`, by key; with none when it reaches none. */
export function withDefs(schema: Json, defs: Json | undefined): Json {
  const { $defs: _, ...root } = schema
  const reached = new Map<string, unknown>()
  const pending = refs(root)
  while (pending.length > 0) {
    const key = pending.pop()!
    if (defs === undefined || !Object.hasOwn(defs, key) || reached.has(key)) continue
    reached.set(key, defs[key])
    pending.push(...refs(defs[key]))
  }
  if (reached.size === 0) return root
  return { $defs: Object.fromEntries([...reached].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))), ...root }
}

/** `value` with each `$ref` into `$defs`, at any depth, naming `rename(key)` in place of `key`. */
export function renameRefs(value: unknown, rename: (key: string) => string): unknown {
  if (Array.isArray(value)) return value.map((item) => renameRefs(item, rename))
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      key === "$ref" && typeof inner === "string" && inner.startsWith(DEFS)
        ? defRef(rename(defKey(inner)))
        : renameRefs(inner, rename),
    ]),
  )
}

/** The `$defs` keys each `$ref` in `value` names, at any depth. */
export function refs(value: unknown): string[] {
  const found: string[] = []
  const walk = (at: unknown) => {
    if (Array.isArray(at)) for (const item of at) walk(item)
    else if (typeof at === "object" && at !== null) {
      for (const [key, inner] of Object.entries(at)) {
        if (key === "$ref" && typeof inner === "string" && inner.startsWith(DEFS)) found.push(defKey(inner))
        else walk(inner)
      }
    }
  }
  walk(value)
  return found
}

/** The `$defs` key that `ref`, a JSON pointer into `$defs`, names: its escapes undone. */
export function defKey(ref: string): string {
  return ref.slice(DEFS.length).replaceAll("~1", "/").replaceAll("~0", "~")
}

/** The JSON pointer into `$defs` that names `key`. */
export function defRef(key: string): string {
  return DEFS + key.replaceAll("~", "~0").replaceAll("/", "~1")
}
