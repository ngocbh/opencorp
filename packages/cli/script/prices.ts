// Writes the model prices the office ships (packages/office/src/models/catalog.json) from models.dev's catalog: the
// providers yian supports, and each model's input, output and cache rates, keys sorted.
//
// From packages/cli: `bun run prices`, before a release.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { catalogFrom, catalogText, MODELS_DEV_URL } from "@opencorp/office/models/catalog"

const CLI = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const SNAPSHOT = path.join(CLI, "../office/src/models/catalog.json")

const response = await fetch(MODELS_DEV_URL, { signal: AbortSignal.timeout(60_000) })
if (!response.ok) throw new Error(`models.dev answered ${response.status}`)
const catalog = catalogFrom(await response.json())
const count = Object.values(catalog.providers).reduce((sum, models) => sum + Object.keys(models).length, 0)
if (count === 0) throw new Error("models.dev listed no priced models")
fs.writeFileSync(SNAPSHOT, catalogText(catalog))
console.log(`wrote ${count} models to ${path.relative(process.cwd(), SNAPSHOT)}`)
