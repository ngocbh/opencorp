import type { ConnectionList } from "@opencorp/protocol"
import { expect, test } from "bun:test"
import { modelLabel } from "@opencorp/client"
import { costLabel } from "../../../src/routes/session/sidebar"

const list: ConnectionList = {
  connections: [
    { name: "office", provider: "azure", method: "api_key", model: "gpt-4o" },
    { name: "chatgpt", provider: "chatgpt", method: "subscription", model: "gpt-5" },
  ],
  default: "office",
  can_manage: true,
}

test("costLabel gives the cost, against the cap when there is one", () => {
  expect(costLabel({ cost: 0.12, cost_cap_usd: null, connection: "office" }, list)).toBe("$0.12")
  expect(costLabel({ cost: 0.12, cost_cap_usd: 5, connection: "office" }, list)).toBe("$0.12 of $5.00")
  // A null connection is office.
  expect(costLabel({ cost: 0, cost_cap_usd: null, connection: null }, list)).toBe("$0.00")
  expect(costLabel({ cost_cap_usd: null, connection: "office" }, list)).toBeUndefined()
})

test("without the connection list, costLabel can't tell a subscription and gives the cost alone", () => {
  expect(costLabel({ cost: 0, cost_cap_usd: null, connection: "chatgpt" })).toBe("$0.00")
  expect(costLabel({ cost_cap_usd: null, connection: "chatgpt" })).toBeUndefined()
})

test("on a subscription connection, costLabel says its cost is at API prices, which the subscription doesn't pay", () => {
  expect(costLabel({ cost_cap_usd: null, connection: "chatgpt" }, list)).toBe("$0 on your subscription")
  expect(costLabel({ cost: 1.2, cost_cap_usd: null, connection: "chatgpt" }, list)).toBe(
    "≈$1.20 at API prices, $0 on your subscription",
  )
  expect(costLabel({ cost: 0.4, cost_cap_usd: 5, connection: "chatgpt" }, list)).toBe(
    "≈$0.40 of $5.00 at API prices, $0 on your subscription",
  )
})

test("a cost a subscription ran up is labelled without the connection list, and a key's part shows as paid", () => {
  expect(costLabel({ cost: 1.2, subscription_cost: 1.2, cost_cap_usd: null, connection: "gone" })).toBe(
    "≈$1.20 at API prices, $0 on your subscription",
  )
  expect(costLabel({ cost: 1.5, subscription_cost: 1.2, cost_cap_usd: 5, connection: "office" }, list)).toBe(
    "≈$1.50 of $5.00 at API prices, $0.30 paid",
  )
})

test("a session whose calls were all unpriced shows a dash for its cost, beside its cap", () => {
  expect(costLabel({ cost: 0, unpriced: "all", cost_cap_usd: null, connection: "office" }, list)).toBe("—")
  expect(costLabel({ cost: 0, unpriced: "all", cost_cap_usd: 5, connection: "office" }, list)).toBe("— of $5.00")
  expect(costLabel({ cost: 0, unpriced: "none", cost_cap_usd: null, connection: "office" }, list)).toBe("$0.00")
  expect(costLabel({ cost: 0, unpriced: "all", cost_cap_usd: null, connection: "chatgpt" }, list)).toBe(
    "$0 on your subscription",
  )
})

test("a session some of whose calls were unpriced shows its cost as at least what the priced ones cost", () => {
  expect(costLabel({ cost: 0.4, unpriced: "some", cost_cap_usd: null, connection: "office" }, list)).toBe("≥$0.40")
  expect(costLabel({ cost: 0.4, unpriced: "some", cost_cap_usd: 5, connection: "office" }, list)).toBe(
    "≥$0.40 of $5.00",
  )
  const paid = { cost: 1.5, subscription_cost: 1.2, cost_cap_usd: null, connection: "office" }
  expect(costLabel({ ...paid, unpriced: "some" }, list)).toBe("≥$1.50 at API prices, $0.30 paid")
})

test("a Codex session shows Codex's model and its tokens as unpriced", () => {
  const codex = {
    harness: "codex",
    harness_model: "gpt-5.5-codex",
    cost: 0,
    cost_cap_usd: null,
    connection: "office",
    model: null,
    harness_usage: { input_tokens: 12300, cached_input_tokens: 8000, output_tokens: 900 },
  } as const
  expect(modelLabel(codex)).toBe("gpt-5.5-codex (Codex)")
  expect(costLabel(codex)).toBe("12.3k in · 900 out (Codex login, unpriced)")
  expect(costLabel({ ...codex, harness_usage: null })).toBe("Codex login, unpriced")
  const long = { input_tokens: 1_234_567, cached_input_tokens: 0, output_tokens: 999_999 }
  expect(costLabel({ ...codex, harness_usage: long })).toBe("1.2M in · 1.0M out (Codex login, unpriced)")
  expect(modelLabel({ ...codex, harness_model: null })).toBe("Codex")
})

test("a Claude Code session shows Claude Code's model and its tokens as unpriced", () => {
  const claude = {
    harness: "claude",
    harness_model: "claude-opus-5-5",
    cost: 0,
    cost_cap_usd: null,
    connection: "office",
    model: null,
    harness_usage: { input_tokens: 4200, cached_input_tokens: 0, output_tokens: 310 },
  } as const
  expect(modelLabel(claude)).toBe("claude-opus-5-5 (Claude Code)")
  expect(costLabel(claude)).toBe("4.2k in · 310 out (Claude Code login, unpriced)")
  expect(costLabel({ ...claude, harness_usage: null })).toBe("Claude Code login, unpriced")
  expect(modelLabel({ ...claude, harness_model: null })).toBe("Claude Code")
})
