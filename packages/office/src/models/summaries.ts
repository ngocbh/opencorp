/**
 * The reasoning summary the office asks OpenAI models for, so a run log holds what the model was thinking: OpenAI
 * shares a model's reasoning only as a summary, and only when the request sets `reasoning.summary`. The office's
 * model settings, `office/models.json`, turn it off: a JSON object with
 *
 * - `reasoning_summaries`: whether runs on an OpenAI connection ask for a reasoning summary (true by default).
 */
import fs from "node:fs"
import path from "node:path"
import type { LlmConfig } from "./provider.ts"

/** The summary the office asks for: OpenAI's own choice of how much to say. */
export const SUMMARY = "auto"

/** The office's model settings, in its folder. */
export const SETTINGS_FILE = "models.json"

const KEYS = ["reasoning_summaries"]

/** The office's model settings: whether runs ask for reasoning summaries, and why `models.json` was ignored, when it
 *  was. */
export interface ModelSettings {
  reasoningSummaries: boolean
  problem: string | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * `office/models.json` over the defaults, read now; a missing file means the defaults. A file that exists but can't be
 * read or isn't valid is ignored and named in `problem`, and turns reasoning summaries off: the owner may have written
 * it to turn them off, so a typo must not turn them back on. The problem never quotes a value, only unknown key names.
 */
export function readModelSettings(office: string): ModelSettings {
  const file = path.join(office, SETTINGS_FILE)
  const ignored = (problem: string): ModelSettings => ({ reasoningSummaries: false, problem })
  let raw: Buffer
  try {
    raw = fs.readFileSync(file)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === "ENOENT") return { reasoningSummaries: true, problem: null }
    return ignored(`${file} can't be read: ${code ?? "error"}`)
  }
  let data: unknown
  try {
    // ignoreBOM keeps a leading BOM, so JSON.parse refuses it, as hq.json's reader does.
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw))
  } catch {
    return ignored(`${file}: not valid JSON`)
  }
  if (!isRecord(data)) return ignored(`${file}: must be a JSON object`)
  const unknown = Object.keys(data).filter((key) => !KEYS.includes(key))
  if (unknown.length) {
    const quoted = (names: string[]) => `[${names.map((name) => JSON.stringify(name)).join(", ")}]`
    return ignored(`${file}: unknown keys ${quoted(unknown.sort())}; known: ${quoted(KEYS)}`)
  }
  const value = data.reasoning_summaries ?? true
  if (typeof value !== "boolean") return ignored(`${file}: reasoning_summaries must be true or false`)
  return { reasoningSummaries: value, problem: null }
}

/** `llm` with `openai.reasoning.summary` set to `SUMMARY`, its other `openai` and `reasoning` fields kept; `llm` itself
 *  when it sets a summary of its own, or holds an `openai` block or `reasoning` that isn't an object (yian's check
 *  refuses those). Never changes `llm`. */
export function withSummary(llm: LlmConfig): LlmConfig {
  const block = llm.openai ?? {}
  if (!isRecord(block)) return llm
  const reasoning = block.reasoning ?? {}
  if (!isRecord(reasoning) || (reasoning.summary !== undefined && reasoning.summary !== null)) return llm
  return { ...llm, openai: { ...block, reasoning: { ...reasoning, summary: SUMMARY } } }
}

/** The reasoning summary `llm` asks for, or null. */
export function summaryOf(llm: LlmConfig | null): string | null {
  const block = llm?.openai
  const reasoning = isRecord(block) ? block.reasoning : undefined
  const summary = isRecord(reasoning) ? reasoning.summary : undefined
  return typeof summary === "string" ? summary : null
}

/** `llm` without `openai.reasoning.summary`, and without the `reasoning` and `openai` it leaves empty: the config as
 *  the connection gives it, whatever summary a run's copy asks for. */
export function withoutSummary(llm: LlmConfig): LlmConfig {
  const block = llm.openai
  if (!isRecord(block) || !isRecord(block.reasoning) || !Object.hasOwn(block.reasoning, "summary")) return llm
  const { summary: _, ...reasoning } = block.reasoning
  const { reasoning: __, ...rest } = block
  const openai = Object.keys(reasoning).length > 0 ? { ...rest, reasoning } : rest
  const { openai: ___, ...others } = llm
  return Object.keys(openai).length > 0 ? { ...others, openai } : others
}

/** Whether a model check's `problem` names reasoning, as a provider's refusal of a reasoning summary does ("Unsupported
 *  parameter: 'reasoning.summary'", "must be verified to generate reasoning summaries"). */
export function mentionsReasoning(problem: string): boolean {
  return /reasoning/i.test(problem)
}
