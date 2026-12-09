/** Session cost: model-call usage priced per model, and the session's cap. */
import type { CompanyDefaults } from "@opencorp/protocol"
import type { z } from "zod"
import type { SessionRecord } from "../runtime/store/store.ts"
import type { Price } from "./provider.ts"

/** The data form of one model call's usage (yian's `TokenUsage.toJSON()`, as it crosses the worker channel). */
export interface CallUsage {
  input_tokens: number
  output_tokens: number
}

/** The price of a model no list prices: high, so an unknown model hits its cap early. */
export const DEFAULT_PRICE: Price = Object.freeze({ input: 15, output: 75 })

/** Anthropic's API prices in USD per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing
 *  (read 2026-11-03). Haiku 5.5 costs more on prompts over 100K tokens; a `Price` has no tiers, so this is its base. */
export const KNOWN_PRICES: Readonly<Record<string, Price>> = Object.freeze({
  "claude-fable-5-2": { input: 8, output: 40 },
  "claude-mythos-5-2": { input: 8, output: 40 },
  "claude-fable-5-1": { input: 10, output: 50 },
  "claude-mythos-5-1": { input: 10, output: 50 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-haiku-4-5": { input: 1, output: 5 },
})

/** The price of `model`: from `prices`, else `KNOWN_PRICES`; undefined when neither lists it. */
export function priceOf(prices: Readonly<Record<string, Price>>, model: string | null | undefined): Price | undefined {
  const key = model || ""
  // Own keys only: a model named `constructor` or `__proto__` must not price at an inherited property.
  if (Object.hasOwn(prices, key)) return prices[key]
  if (Object.hasOwn(KNOWN_PRICES, key)) return KNOWN_PRICES[key]
  return undefined
}

/** The price of one model call's `usage`; `default` prices a model `priceOf` doesn't. */
export function callUsd(
  prices: Readonly<Record<string, Price>>,
  model: string | null | undefined,
  usage: CallUsage,
  { default: fallback = DEFAULT_PRICE }: { default?: Price } = {},
): number {
  const price = priceOf(prices, model) ?? fallback
  return (usage.input_tokens * price.input + usage.output_tokens * price.output) / 1_000_000
}

/** The session's cap in USD: its own, else the company default. */
export function costCap(session: SessionRecord, defaults: z.output<typeof CompanyDefaults>): number {
  return session.cost_cap_usd ?? defaults.cost_cap_usd
}
