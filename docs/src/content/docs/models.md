---
title: "Models"
description: "The reasoning summaries the office asks OpenAI models for, the keys of models.json, and model prices."
---

Your employees' chats run on the office's connections: the one `opencorp init` saves, and any you add. This page
covers what the office asks of a model beyond the connection itself, and how to turn it off.

A chat's run may use any of the office's connections, which `/model` switches between. An SOP's run, Auto's check and
HQ's learning each use only their own connection. An agent in a flow whose `llm_config` names a connection its run may
not use, or another provider, fails the run, which says what the agent asked for and the connections the run may use,
so every call is priced and capped on a connection the office knows.

## Reasoning summaries

OpenAI shares a model's reasoning only as a summary, and only when a request asks for one. So every run on an OpenAI
connection (an API key, a ChatGPT subscription, an Azure OpenAI resource or another endpoint) asks for one, with
`reasoning: {summary: "auto"}`, and [Run Logs](/hq/#model-calls) shows it as the model's thought. Requests to other
providers are as the connection gives them.

- A connection's own reasoning settings stay: the summary joins an `effort` it sets, and a `summary` it sets is sent
  as it is.
- A flow or agent whose `llm_config` sets its own `openai: {reasoning: ...}` replaces the whole `reasoning` setting,
  summary included, so it should add `summary: auto` itself.
- A model that doesn't reason, or an organization OpenAI hasn't verified, may refuse the summary. So the office
  checks each model with one short reply that asks for a summary, once per key, endpoint and model, before any run
  asks it for one: when `opencorp init` or `opencorp onboard` sets the model up, when you add a connection, when
  `/model` picks the model (the switch waits for the check), and before a chat's or Auto's check's first run on it.
  When the provider refuses the summary and the model answers without, runs on that model ask for none, and the
  setup commands tell you.
- `/model` keeps the chat's run either way: its next reply asks for a summary when the office asks the new model for
  one.
- A refusal can still reach a reply, when a check couldn't tell or the provider changes its answer. That reply fails
  once: the chat says so, and the fresh run that replaces it asks for none. An [SOP thread](/team/#how-an-sop-runs)
  gets no fresh run, so it fails, saying so; new runs on that model ask for none.

The office remembers what each model's provider said by the connection's key, endpoint and model, in
`~/.opencorp/office/connections/_summaries.json`. Delete the file to check every model again.

## models.json

The office's model settings are in `~/.opencorp/office/models.json` (under `$OPENCORP_HOME` when set). The file is
optional; create it if it doesn't exist. It's a JSON object with this key:

- `reasoning_summaries`: whether runs on an OpenAI connection ask for a reasoning summary; `true` by default.

```json
{ "reasoning_summaries": false }
```

The office reads the file for each run, so there's nothing to restart: each chat takes a change at its next reply,
in the same run; an SOP thread keeps what its run started with. A file the office can't read, or one with an unknown
key or a bad value, turns reasoning summaries off until it's fixed, and the office log says why.

## Prices

A chat's cost, and the cost cap that counts it, come from each model call's tokens at the model's price on the
connection the call ran on, which the engine names by its id as the call finishes. The price is that connection's own,
when it lists the model, else the one [models.dev](https://models.dev) lists for the connection's provider. A ChatGPT
subscription shows its cost at OpenAI's API price, and no cost cap counts it. A call on a connection that has since
been removed, or that the office can't read at that moment, costs what models.dev lists for its provider, as on a key.
A call the engine names no connection for counts at the prices of the connection its run started on.

The office ships a copy of models.dev's prices and, while it runs, refreshes it about once a day into
`~/.opencorp/office/prices.json`. The refresh is a plain download of models.dev's public catalog and sends nothing
about you. To turn it off, set `OPENCORP_PRICE_FETCH=0` in the shell you run `opencorp start` or `opencorp restart`
from; the office then prices from the copy it has.

A connection's own prices are in `~/.opencorp/office/connections/prices.json`, under the connection's id, then by
model, in USD per million tokens. `opencorp doctor` shows each connection's id.

- `input` and `output`: the prompt's tokens and the reply's.
- `cache_read` and `cache_write`: the prompt's tokens read from and written to the provider's prompt cache. Without
  them, cached tokens cost as much as `input`.

```json
{ "<connection id>": { "claude-sonnet-4-5": { "input": 3, "output": 15, "cache_read": 0.3, "cache_write": 3.75 } } }
```

Prices given to `opencorp init` or `opencorp onboard` with `--provider-stdin` are saved there. `/connect` takes none:
add a connection's prices to the file by hand. Removing a connection removes its prices.

A call to a model neither the file nor models.dev lists is unpriced: it counts $0, toward the cost cap too. A chat
whose calls are all unpriced shows a dash for its cost, and one switched to such a model partway shows what its priced
calls cost as a floor, like `≥$0.40`. `opencorp doctor` warns about a key connection whose model has no price.
