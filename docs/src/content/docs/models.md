---
title: "Models"
description: "The reasoning summaries the office asks OpenAI models for, and the keys of models.json."
---

Your employees' chats run on the office's connections: the one `opencorp init` saves, and any you add. This page
covers what the office asks of a model beyond the connection itself, and how to turn it off.

## Reasoning summaries

OpenAI shares a model's reasoning only as a summary, and only when a request asks for one. So every run on an OpenAI
connection (an API key, a ChatGPT subscription, an Azure OpenAI resource or another endpoint) asks for one, with
`reasoning: {summary: "auto"}`, and [Run Logs](/hq/#model-calls) shows it as the model's thought. Requests to other
providers are as the connection gives them.

- A connection's own reasoning settings stay: the summary joins an `effort` it sets, and a `summary` it sets is sent
  as it is.
- A model that doesn't reason, or an organization OpenAI hasn't verified, may refuse the summary. The model check
  that `opencorp init`, `opencorp onboard` and adding a connection run asks for one too. When the provider refuses it
  and the model answers without, the model is saved, you're told, and runs on it ask for none.
- A reply refused for its summary fails once: the chat says so, and the fresh run that replaces it asks for none.
- `/model` keeps the chat's run when the office asks both models for a summary, or neither. When it asks only one of
  them, the chat moves to a fresh run, which keeps the conversation.

The office remembers each refusal by the connection's key, endpoint and model, in
`~/.opencorp/office/connections/_summaries.json`. Delete the file to ask every model again.

## models.json

The office's model settings are in `~/.opencorp/office/models.json` (under `$OPENCORP_HOME` when set). The file is
optional; create it if it doesn't exist. It's a JSON object with this key:

- `reasoning_summaries`: whether runs on an OpenAI connection ask for a reasoning summary; `true` by default.

```json
{ "reasoning_summaries": false }
```

The office reads the file for each run, so there's nothing to restart: each chat takes a change at its next reply,
in a fresh run that keeps the conversation. A file the office can't read, or one with an unknown key or a bad value,
turns reasoning summaries off until it's fixed, and the office log says why.
