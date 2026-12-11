/** An SOP's forms: the JSON Schema of the inputs a start gives, of the values each typed inbox of its thread takes, and
 *  the forms of the SOPs a person lists. */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { expect, setDefaultTimeout, test } from "bun:test"
import { loadConfined, UnopenedFile } from "../../../src/company/flows.ts"
import { loadRepo } from "../../../src/company/loader.ts"
import { inboxSchemas, sopForms, startSchema } from "../../../src/features/chat/sop_inputs.ts"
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
