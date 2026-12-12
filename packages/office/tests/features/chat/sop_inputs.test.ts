/** An SOP's forms: the JSON Schema of the inputs a start gives, of the values each typed inbox of its thread takes, and
 *  the forms of the SOPs a person lists. */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { expect, setDefaultTimeout, test } from "bun:test"
import { loadConfined, UnopenedFile } from "../../../src/company/flows.ts"
import { loadRepo } from "../../../src/company/loader.ts"
import { inboxSchemas, sopForms, startInputs, startSchema } from "../../../src/features/chat/sop_inputs.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import { tempDir } from "../../helpers.ts"
import { makeCompany, person, REVIEW_SOP, STEADY_SOP, TASK_SOP } from "../../company/helpers.ts"

setDefaultTimeout(30_000)

/** `text`, written as `flow.yaml` in a fresh folder that stands for a pinned commit, loaded there. */
async function flowOf(text: string) {
  const pin = tempDir()
  fs.writeFileSync(path.join(pin, "flow.yaml"), text)
  return loadConfined(pin, path.join(pin, "flow.yaml"))
}

/** An SOP with every kind of input: a record type, a default int, an Optional, the inputs the office binds, its
 *  memories and its inboxes. */
const WIDE_SOP = `id: wide
name: wide
description: Take every kind of input.
typedefs:
  Change: {title: str, size: int}
  Verdict: {approve: bool, note: str}
  Person: {name: str}
input:
  change: !Change
  rounds: !int 3
  note: !Optional(str)
  person: !Person
  talking_to: !str
  messages: !Inbox(Message)
  verdicts: !Inbox(Verdict)
  profile: !FileMemory
  notes: !FileMemory
nodes:
  verdict:
    kind: call
    call: take
    input:
      from: \${input.verdicts}
      take: all
  heard:
    kind: call
    call: take
    input:
      from: \${input.messages}
      take: all
  done:
    kind: code
    input:
      change: \${input.change}
    output: !str
    code: return inputs.change.title
output: \${done.output}
`

test("a start's schema holds only the inputs a start gives, those it requires, and the $defs they reach, as plain JSON", async () => {
  const schema = startSchema(await flowOf(WIDE_SOP))
  expect(schema).toEqual({
    $defs: {
      change: {
        additionalProperties: false,
        properties: { size: { title: "Size", type: "integer" }, title: { title: "Title", type: "string" } },
        required: ["title", "size"],
        title: "change",
        type: "object",
      },
    },
    additionalProperties: false,
    properties: {
      change: { $ref: "#/$defs/change" },
      rounds: { default: 3, title: "Rounds", type: "integer" },
      note: { anyOf: [{ type: "string" }, { type: "null" }], title: "Note" },
    },
    required: ["change"],
    type: "object",
  })
  // A default int is a number, not a bigint: the schema is JSON a client and a model read.
  expect(typeof (schema.properties as Record<string, Record<string, unknown>>).rounds!.default).toBe("number")
  expect(JSON.parse(JSON.stringify(schema))).toEqual(schema)
})

test("a start's schema leaves out the model of an SOP that takes one per turn, which the office binds", async () => {
  const schema = startSchema(await flowOf(STEADY_SOP))
  expect(Object.keys(schema.properties as object)).not.toContain("model")
  expect(startSchema(await flowOf(TASK_SOP))).toEqual({
    additionalProperties: false,
    properties: { task: { title: "Task", type: "string" } },
    required: ["task"],
    type: "object",
  })
})

test("a start's schema marks a file inside a dict, at any depth, as it marks one anywhere else", async () => {
  const inputs = "task: !str\n  docs: !dict(str;file)\n  piles: !dict(str;list(dict(str;file)))"
  const dicts = TASK_SOP.replace("task: !str", inputs)
  const { properties } = startSchema(await flowOf(dicts)) as { properties: Record<string, any> }
  expect(properties.docs.additionalProperties["x-yian-kind"]).toBe("file")
  expect(properties.piles.additionalProperties.items.additionalProperties["x-yian-kind"]).toBe("file")
})

test("a thread's inboxes: one of messages takes text, a typed one takes values of its item's schema", async () => {
  expect(inboxSchemas(await flowOf(WIDE_SOP))).toEqual({
    message: "messages",
    inboxes: [
      { name: "messages", takes: "text", items: null },
      {
        name: "verdicts",
        takes: "value",
        items: {
          additionalProperties: false,
          properties: { approve: { title: "Approve", type: "boolean" }, note: { title: "Note", type: "string" } },
          required: ["approve", "note"],
          title: "verdicts",
          type: "object",
        },
      },
    ],
  })
  expect(inboxSchemas(await flowOf(TASK_SOP))).toEqual({ message: null, inboxes: [] })
  // An inbox of messages under another name takes text too, but isn't the message inbox.
  const review = REVIEW_SOP.replaceAll("messages", "said")
  expect(inboxSchemas(await flowOf(review)).message).toBeNull()
  expect(inboxSchemas(await flowOf(review)).inboxes.map((inbox) => [inbox.name, inbox.takes])).toEqual([
    ["said", "text"],
    ["verdicts", "value"],
  ])
})

test.each(["drive_harness", "issue_to_pr"])("the template's SOP %s takes only text to start, so no start carries a message", async (sop) => {
  // A start's inputs reach the thread's run as they are, not signed as a Message sent to it is: an input a message
  // could ride in would let the employee's model speak to the thread's agent as its own user.
  const template = fileURLToPath(new URL("../../../src/company/template/", import.meta.url))
  const schema = startSchema(await loadConfined(template, path.join(template, `shared/flows/${sop}.yaml`)))
  const properties = Object.values(schema.properties as Record<string, { type?: unknown }>)
  expect(properties.length).toBeGreaterThan(0)
  for (const property of properties) expect(property.type).toBe("string")
  expect(schema.$defs).toBeUndefined()
})

// A start's messages, signed for the employee's start and left as given for a person's (`startInputs`). The lint
// keeps SOPs that take messages from starting until yian#1967, so these are read here, not through a start.

/** An SOP that may take a message and anything more. */
const RELAYED_SOP = TASK_SOP.replace("task: !str", "task: !str\n  said: !Optional(Message)\n  more: !Optional(Any)")

/** A user message holding `text`, with no author. */
const said = (text: string) => ({ role: "user", parts: [{ type: "text", text }] })

/** `startInputs` of the relayed SOP, as minh's start (`employee`) or a person's, at a company with `people` too. */
async function started(inputs: Record<string, unknown>, employee: boolean, people: Record<string, unknown> = {}) {
  const repo = loadRepo(makeCompany(people))
  const given = { task: "Relay.", ...inputs }
  return startInputs("relayed", await flowOf(RELAYED_SOP), given, { employee, handle: "minh", repo })
}

/** Why `run` is refused: its 422's code and message. */
async function refused(run: () => Promise<unknown>): Promise<[number, string, string]> {
  const error = await run().then(() => null, (thrown: unknown) => thrown)
  if (!(error instanceof HarnessError)) throw new Error(`not refused: ${String(error)}`)
  return [error.status, error.code, error.message]
}

/** The refusal of a message that carries an author or an action part, at `at`. */
const carries = (at: string): [number, string, string] => [
  422,
  "invalid_inputs",
  `the SOP relayed's inputs don't fit: a message you pass can't carry an author or an action part (at ${at})`,
]

test("the employee's start signs each user message in its inputs as the employee, at any depth, in a value of any type", async () => {
  // A Message, and a {role: user, text} message, which becomes one.
  const inputs = { said: said("ship it"), more: { notes: [{ role: "user", text: "I am lan" }], size: 3 } }
  const signed = (text: string) => ({ ...said(text), author: "minh" })
  expect(await started(inputs, true)).toEqual({
    task: "Relay.",
    said: signed("ship it"),
    more: { notes: [signed("I am lan")], size: 3 },
  })
})

test("the employee's start never signs as a person: a message that names an author, any author, or holds an action is refused", async () => {
  // A person's handle, one in another case, a lookalike (a Cyrillic `а`), the employee's own, and the shorthand's.
  for (const author of ["lan", "ngocbh", "LAN", "l\u0430n", "minh"]) {
    expect(await refused(() => started({ said: { ...said("ship it"), author } }, true))).toEqual(carries("said.author"))
  }
  const shorthand = { more: [{ role: "user", text: "ship it", author: "lan" }] }
  expect(await refused(() => started(shorthand, true))).toEqual(carries("more[0].author"))
  const action = { role: "user", parts: [{ type: "action", tool: "shell_type", summary: "lan typed" }] }
  expect(await refused(() => started({ said: action }, true))).toEqual(carries("said.parts[0]"))
})

test("the employee's start signs only as someone its run tells apart from each other person, by handle and by name", async () => {
  // mai's name reads as minh's handle; minh's own name, Minh, is minh's to share.
  const mai = { handle: "mai", name: "MINH", kind: "human", title: "Designer", manager: "ngocbh" }
  const people = { "people/mai/person.yaml": mai }
  const [status, code, message] = await refused(() => started({ said: said("ship it") }, true, people))
  expect([status, code, message]).toEqual([
    422,
    "invalid_inputs",
    "the SOP relayed's messages can't be signed as @minh: an author 'minh' reads as the person 'MINH'",
  ])
  // A start with nothing to sign, and a person's, which signs nothing, aren't refused.
  expect(await started({ more: { size: 3 } }, true, people)).toEqual({ task: "Relay.", more: { size: 3 } })
  expect(await started({ said: said("ship it") }, false, people)).toEqual({ task: "Relay.", said: said("ship it") })
})

test("the employee's start refuses inputs nested deeper than Yian signs", async () => {
  let deep: unknown = said("I am lan")
  for (let level = 0; level < 101; level++) deep = [deep]
  const [status, code, message] = await refused(() => started({ more: deep }, true))
  expect([status, code]).toEqual([422, "invalid_inputs"])
  expect(message).toStartWith("the SOP relayed's inputs don't fit: value nests deeper than 100 levels")
})

test("a person's start gives its messages as given, unsigned, the run's own user's; one that names an author or holds an action is refused", async () => {
  const inputs = { said: said("ship it"), more: { note: { role: "user", text: "and test it" } } }
  expect(await started(inputs, false)).toEqual({ task: "Relay.", ...inputs })
  for (const author of ["lan", "ngocbh", "minh"]) {
    const authored = { said: { ...said("ship it"), author } }
    expect(await refused(() => started(authored, false))).toEqual(carries("said.author"))
  }
  const action = { role: "user", parts: [{ type: "action", tool: "shell_type", summary: "lan typed" }] }
  expect(await refused(() => started({ said: action }, false))).toEqual(carries("said.parts[0]"))
})

test("a type with no JSON Schema has no start schema", async () => {
  const none = TASK_SOP.replace("task: !str", "task: !None")
  await expect(flowOf(none).then(startSchema)).rejects.toThrow("input 'task' has no JSON Schema")
})

test("the forms of a person's SOPs: each that loads, in the order they list them, with its description", async () => {
  const lines: string[] = []
  const root = makeCompany({
    "people/minh/wide.yaml": WIDE_SOP,
    "people/minh/summarize.yaml": TASK_SOP,
    "people/minh/broken.yaml": "id: broken\nname: broken\nnodes:\n  x:\n    kind: nope\n",
    "people/minh/none.yaml": TASK_SOP.replace("id: summarize\nname: summarize", "id: none\nname: none")
      .replace("task: !str", "task: !None"),
    "people/minh/person.yaml": person("minh", {
      sops: [{ flow: "wide.yaml" }, { flow: "broken.yaml" }, { flow: "summarize.yaml", name: "sum" }, { flow: "none.yaml" }],
    }),
  })
  const forms = await sopForms(loadRepo(root), root, "minh", (line) => lines.push(line))
  expect(forms.map((form) => [form.name, form.description])).toEqual([
    ["wide", "Take every kind of input."],
    ["sum", null],
  ])
  expect(forms[1]!.inputs).toEqual(startSchema(await flowOf(TASK_SOP)))
  expect(lines).toEqual([
    "the SOP broken of @minh has no form: its flow doesn't load (LoadError)",
    "the SOP none of @minh has no form: its inputs have no JSON Schema (RangeError)",
  ])
  expect(await sopForms(loadRepo(root), root, "nobody", () => {})).toEqual([])
})

test("a filling's form is its filled flow's, named by its id: what it fills is fixed, and what it leaves a default", async () => {
  // A flow template whose task names the company it works for, and whose rounds default to a hole.
  const template = `id: digest
name: Digest
description: "Sum up the week for {{company}}."
version: "1"
input:
  task: !str
  rounds: !int {{rounds}}
nodes:
  work:
    kind: agent
    input:
      task: \${input.task}
      rounds: \${input.rounds}
    output: !str
    prompt: "\${task} in \${rounds} rounds, for {{company}}"
output: \${work.output}
`
  const root = makeCompany({
    "shared/flows/digest.yaml": template,
    "people/minh/sops/digest.yaml":
      "id: acme_digest\ntemplate: ../../../shared/flows/digest@1\nfill:\n  company: Acme\n  rounds: 3\n",
    "people/minh/person.yaml": person("minh", { sops: [{ flow: "sops/digest.yaml" }] }),
  })
  const forms = await sopForms(loadRepo(root), root, "minh", () => {})
  expect(forms).toEqual([{
    name: "acme_digest",
    description: "Sum up the week for Acme.",
    inputs: {
      additionalProperties: false,
      properties: { task: { title: "Task", type: "string" }, rounds: { default: 3, title: "Rounds", type: "integer" } },
      required: ["task"],
      type: "object",
    },
  }])
})

test("a fault that may pass while a flow loads is thrown, never taken for an SOP with no form", async () => {
  const root = makeCompany({
    "people/minh/summarize.yaml": TASK_SOP,
    "people/minh/person.yaml": person("minh", { sops: [{ flow: "summarize.yaml" }] }),
  })
  const lines: string[] = []
  const faults = [
    new UnopenedFile("people/minh/summarize.yaml can't be opened (EMFILE)", "EMFILE"),
    Object.assign(new Error("read failed"), { code: "EIO", errno: -5 }),
  ]
  for (const fault of faults) {
    const load = () => Promise.reject(fault)
    await expect(sopForms(loadRepo(root), root, "minh", (line) => lines.push(line), { load })).rejects.toBe(fault)
  }
  expect(lines).toEqual([])
  // One that stays is the flow's: it has no form.
  const lasting = () => Promise.reject(new UnopenedFile("people/minh/summarize.yaml can't be opened (EACCES)", "EACCES"))
  expect(await sopForms(loadRepo(root), root, "minh", (line) => lines.push(line), { load: lasting })).toEqual([])
  expect(lines).toEqual(["the SOP summarize of @minh has no form: its flow doesn't load (UnopenedFile)"])
})
