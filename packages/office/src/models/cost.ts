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

/** One model call as the session's cost records it: its run, its model (null when not known), its price (null when no
 *  price list priced its model), whether it ran on a subscription, and the id of the connection it ran on (null when
 *  it named none). */
export interface ChargedCall {
  runId: string
  model: string | null
  usd: number | null
  subscription: boolean
  connectionId: string | null
}

/** The price of one model call's `usage`, its cache reads and writes at the price's cache rates; null when `prices`
 *  doesn't list its model. */
export function callUsd(
  prices: Readonly<Record<string, Price>>,
  model: string | null | undefined,
  usage: CallUsage,
): number | null {
  const key = model || ""
  // Own keys only: a model named `constructor` or `__proto__` must not price at an inherited property.
  if (!Object.hasOwn(prices, key)) return null
  const price = prices[key]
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

/** The session's cap in USD: its own, else the company default; null for no cap. */
export function costCap(session: SessionRecord, defaults: z.output<typeof CompanyDefaults>): number | null {
  return session.cost_cap_usd ?? defaults.cost_cap_usd
}
