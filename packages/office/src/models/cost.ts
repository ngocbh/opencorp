/** Session cost: model-call usage priced per model, and the session's cap. */
import type { CompanyDefaults } from "@opencorp/protocol"
import type { z } from "zod"
import type { SessionRecord } from "../runtime/store/store.ts"
import type { Price } from "./provider.ts"

/** The data form of one model call's usage (yian's `TokenUsage.toJSON()`, as it crosses the worker channel). */
export interface CallUsage {
  /** Every prompt token, cache reads and writes included: yian makes it so for every provider. */
  input_tokens: number
  output_tokens: number
  cache_read_tokens?: number | null
  cache_creation_tokens?: number | null
}

/** The price of a model the provider file doesn't list: high, so an unknown model hits its cap early. */
export const DEFAULT_PRICE: Price = Object.freeze({ input: 15, output: 75 })

/** The price of one model call's `usage`, its cache reads and writes at the price's cache rates; `default` prices a
 *  model `prices` doesn't list. */
export function callUsd(
  prices: Readonly<Record<string, Price>>,
  model: string | null | undefined,
  usage: CallUsage,
  { default: fallback = DEFAULT_PRICE }: { default?: Price } = {},
): number {
  const key = model || ""
  // Own keys only: a model named `constructor` or `__proto__` must not price at an inherited property.
  const price = Object.hasOwn(prices, key) ? prices[key] : fallback
  const read = count(usage.cache_read_tokens)
  const write = count(usage.cache_creation_tokens)
  const fresh = Math.max(0, usage.input_tokens - read - write)
  const cached = read * (price.cache_read ?? price.input) + write * (price.cache_write ?? price.input)
  return (fresh * price.input + cached + usage.output_tokens * price.output) / 1_000_000
}

/** `tokens`, or 0 when the provider reported no count. */
function count(tokens: number | null | undefined): number {
  return Number.isFinite(tokens) ? (tokens as number) : 0
}

/** The session's cap in USD: its own, else the company default. */
export function costCap(session: SessionRecord, defaults: z.output<typeof CompanyDefaults>): number {
  return session.cost_cap_usd ?? defaults.cost_cap_usd
}
