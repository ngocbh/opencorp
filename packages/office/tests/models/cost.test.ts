/** Session cost: model-call usage priced per model, and the session's cap. */
import { expect, test } from "bun:test"
import { CompanyDefaults } from "@opencorp/protocol"
import { DEFAULT_PRICE, callUsd, costCap } from "../../src/models/cost.ts"
import { session } from "../runtime/store/helpers.ts"

test("a listed model uses its price", () => {
  const usage = { input_tokens: 1_000_000, output_tokens: 2_000_000, total_tokens: 3_000_000 }
  expect(callUsd({ m: { input: 3, output: 15 } }, "m", usage)).toBeCloseTo(33.0, 9)
})

test("an unlisted or missing model uses the default price", () => {
  const usage = { input_tokens: 10, output_tokens: 3, total_tokens: 13 }
  const expected = (10 * DEFAULT_PRICE.input + 3 * DEFAULT_PRICE.output) / 1_000_000
  expect(callUsd({}, "stub", usage)).toBeCloseTo(expected, 9)
  expect(callUsd({}, null, usage)).toBeCloseTo(expected, 9)
})

// $2 in, $10 out, $0.10 cache read, $2.50 cache write per million tokens.
const CACHED = { m: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 } }

test("cache reads are charged at the cache read rate, whether the provider reports cache writes or not", () => {
  // 1,000 fresh x $2 + 9,000 read x $0.10 + 500 out x $10 = $0.0079.
  const anthropic = { input_tokens: 10_000, output_tokens: 500, cache_read_tokens: 9_000, cache_creation_tokens: 0 }
  const openai = { input_tokens: 10_000, output_tokens: 500, cache_read_tokens: 9_000, cache_creation_tokens: null }
  expect(callUsd(CACHED, "m", anthropic)).toBeCloseTo(0.0079, 12)
  expect(callUsd(CACHED, "m", openai)).toBeCloseTo(0.0079, 12)
})

test("cache writes are charged at the cache write rate", () => {
  // 6,000 fresh x $2 + 4,000 written x $2.50 = $0.022.
  const usage = { input_tokens: 10_000, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 4_000 }
  expect(callUsd(CACHED, "m", usage)).toBeCloseTo(0.022, 12)
})

test("a price without cache rates charges cache tokens as input", () => {
  // 10,000 in x $3 + 500 out x $15 = $0.0375, as if none were cached.
  const usage = { input_tokens: 10_000, output_tokens: 500, cache_read_tokens: 9_000, cache_creation_tokens: 500 }
  expect(callUsd({ m: { input: 3, output: 15 } }, "m", usage)).toBeCloseTo(0.0375, 12)
})

test("a cache rate the price doesn't list falls back to the input rate", () => {
  // 2,000 fresh x $2 + 6,000 read x $0.10 + 2,000 written x $2 = $0.0086.
  const usage = { input_tokens: 10_000, output_tokens: 0, cache_read_tokens: 6_000, cache_creation_tokens: 2_000 }
  expect(callUsd({ m: { input: 2, output: 10, cache_read: 0.1 } }, "m", usage)).toBeCloseTo(0.0086, 12)
})

test("cache counts above the input count leave no negative fresh input", () => {
  // 150 read x $0.10 = $0.000015, and no fresh input.
  const usage = { input_tokens: 100, output_tokens: 0, cache_read_tokens: 150 }
  expect(callUsd(CACHED, "m", usage)).toBeCloseTo(0.000015, 12)
})

test("the cap is the sessions own else the company default", () => {
  const defaults = CompanyDefaults.parse({ cost_cap_usd: 5 })
  expect(costCap(session(), defaults)).toBe(5)
  expect(costCap(session({ cost_cap_usd: 0.5 }), defaults)).toBe(0.5)
  expect(costCap(session({ cost_cap_usd: 0 }), defaults)).toBe(0)
})

test("a model named like an object property uses the default price", () => {
  const usage = { input_tokens: 10, output_tokens: 3, total_tokens: 13 }
  const expected = (10 * DEFAULT_PRICE.input + 3 * DEFAULT_PRICE.output) / 1_000_000
  for (const model of ["constructor", "__proto__"]) {
    const usd = callUsd({}, model, usage)
    expect(Number.isFinite(usd)).toBe(true)
    expect(usd).toBeCloseTo(expected, 9)
  }
})
