/** The reasoning summary the office asks OpenAI models for, and the office's model settings that turn it off. */
import fs from "node:fs"
import path from "node:path"
import { expect, test } from "bun:test"
import {
  mentionsReasoning,
  readModelSettings,
  SETTINGS_FILE,
  SUMMARY,
  summaryOf,
  withoutSummary,
  withSummary,
} from "../../src/models/summaries.ts"
import { tempDir } from "../helpers.ts"

test("the summary joins the connection's own openai block and reasoning, never replacing a field of them", () => {
  expect(SUMMARY).toBe("auto")
  expect(withSummary({ provider: "openai", model: "gpt-5.5" })).toEqual({
    provider: "openai",
    model: "gpt-5.5",
    openai: { reasoning: { summary: "auto" } },
  })
  const own = { provider: "openai", model: "gpt-5.5", openai: { reasoning: { effort: "high" }, max_output_tokens: 4096 } }
  expect(withSummary(own)).toEqual({
    provider: "openai",
    model: "gpt-5.5",
    openai: { reasoning: { effort: "high", summary: "auto" }, max_output_tokens: 4096 },
  })
  // The connection's own copy is never changed.
  expect(own.openai.reasoning).toEqual({ effort: "high" })
  // A summary the connection sets itself is sent as it is.
  const detailed = { provider: "openai", model: "gpt-5.5", openai: { reasoning: { summary: "detailed" } } }
  expect(withSummary(detailed)).toEqual(detailed)
  // A block yian won't take is left for yian's check to refuse.
  const broken = { provider: "openai", model: "gpt-5.5", openai: "high" }
  expect(withSummary(broken)).toEqual(broken)
  expect(withSummary({ provider: "openai", openai: { reasoning: "high" } })).toEqual({
    provider: "openai",
    openai: { reasoning: "high" },
  })
})

test("a config's summary is the one its openai block asks for, and without it the config is as the connection had it", () => {
  expect(summaryOf(withSummary({ provider: "openai", model: "m" }))).toBe("auto")
  expect(summaryOf({ provider: "openai", model: "m" })).toBeNull()
  expect(summaryOf({ provider: "openai", openai: { reasoning: { effort: "low" } } })).toBeNull()
  expect(summaryOf(null)).toBeNull()
  for (const llm of [
    { provider: "openai", model: "m" },
    { provider: "openai", model: "m", openai: { reasoning: { effort: "high" }, store: false } },
    { provider: "openai", model: "m", openai: { store: false } },
  ]) {
    expect(withoutSummary(withSummary(llm))).toEqual(llm)
  }
})

test("a provider's refusal names reasoning, and a problem that doesn't is the model's own", () => {
  expect(mentionsReasoning("openai HTTP 400: Unsupported parameter: 'reasoning.summary' is not supported")).toBe(true)
  expect(mentionsReasoning("Your organization must be verified to generate reasoning summaries")).toBe(true)
  expect(mentionsReasoning("Unrecognized request argument supplied: Reasoning")).toBe(true)
  expect(mentionsReasoning("openai HTTP 401: Incorrect API key provided")).toBe(false)
  expect(mentionsReasoning("timed out")).toBe(false)
})

test("reasoning summaries are on unless models.json turns them off", () => {
  const office = tempDir()
  const file = path.join(office, SETTINGS_FILE)
  expect(SETTINGS_FILE).toBe("models.json")
  expect(readModelSettings(office)).toEqual({ reasoningSummaries: true, problem: null })
  fs.writeFileSync(file, JSON.stringify({ reasoning_summaries: false }))
  expect(readModelSettings(office)).toEqual({ reasoningSummaries: false, problem: null })
  fs.writeFileSync(file, JSON.stringify({ reasoning_summaries: true }))
  expect(readModelSettings(office)).toEqual({ reasoningSummaries: true, problem: null })
  fs.writeFileSync(file, "{}")
  expect(readModelSettings(office)).toEqual({ reasoningSummaries: true, problem: null })
})

test("a models.json that can't be read turns reasoning summaries off and says why, never quoting a value", () => {
  const office = tempDir()
  const file = path.join(office, SETTINGS_FILE)
  const cases: [string, string][] = [
    ["{reasoning_summaries: flase}", `${file}: not valid JSON`],
    ['["reasoning_summaries"]', `${file}: must be a JSON object`],
    [JSON.stringify({ reasoning_summaries: "off" }), `${file}: reasoning_summaries must be true or false`],
    [JSON.stringify({ reasoning_summary: false }), `${file}: unknown keys ["reasoning_summary"]; known: ["reasoning_summaries"]`],
  ]
  for (const [text, problem] of cases) {
    fs.writeFileSync(file, text)
    expect([text, readModelSettings(office)]).toEqual([text, { reasoningSummaries: false, problem }])
  }
  fs.rmSync(file)
  fs.mkdirSync(file)
  expect(readModelSettings(office)).toEqual({ reasoningSummaries: false, problem: `${file} can't be read: EISDIR` })
})
