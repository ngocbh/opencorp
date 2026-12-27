import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { z } from "zod"
import { MAX_ATTACHMENTS, ruleWords, SOP_RESULT_BYTES, sopName } from "@opencorp/protocol"
import * as Schemas from "@opencorp/protocol/schemas"

const FIXTURES = new URL("./fixtures/", import.meta.url)
const INVALID = new URL("./fixtures/invalid/", import.meta.url)
const SOURCES = new URL("../src/schemas/", import.meta.url)

const HASH = "d07f963c2bb7a3cc74a910e51ca0075b194da412a93737881f105a55156a988f"
const PASSWORD_HASH = "$scrypt$ln=15,r=8,p=1$c2FsdHNhbHRzYWx0c2FsdA$Z2lHqGqVnSkfU3gS2tlFp2Yzqm7AAw0EC5lyE4X4bMI"

/** Today's protocol defs: every one has a zod schema of the same name. */
const NAMES = [
  "Id", "Handle", "Ulid", "GitId", "DeviceName", "TokenHash", "Device", "PasswordHash", "ConnectionName",
  "Timestamp", "CompanyDefaults", "Company", "PersonPermissions", "SopName", "Sop", "Routine", "Person", "Group",
  "AssetTool", "Grant", "Asset", "WorkItem", "Comment", "Session", "SessionMode", "Unpriced", "HarnessUsage", "Message",
  "MessagePage", "MessageRemoved", "Part", "TextPart", "FilePart", "Attachment", "ToolPart", "ErrorPart", "Permission", "QuestionOption",
  "QuestionPage",
  "AnswerField", "DiscussionEntry", "Approval", "Question", "Profile", "ProfileProposal", "Event", "LiveEvent",
  "CreateSessionRequest", "PromptRequest", "Ack", "CostCapRequest", "SetModeRequest", "SetDeliveryRequest",
  "StartSopRequest", "NewSopRequest", "SopForm", "ThreadInbox", "ThreadInboxes", "InterruptRequest",
  "DeliveryReply", "RepoIssue", "CompanyView", "CommitInfo", "CompanyTreeEntry", "CompanyTree", "CompanyFile", "RunSummary",
  "RunPage", "RunUsage", "RunDetail", "RunNode", "RunDivider", "RunNodePage", "RunNodeValue", "RunNodeFailure",
  "RunNodeDetail", "RunLoading", "RunNodeView", "RunEvent", "RunEventPage", "RunLiveRecord", "RunLiveCall",
  "RunLiveStart", "RunLiveChunk",
  "RunLiveEnd", "RunUpdated", "RunCallToolCall", "RunCallConnection", "RunCallEntry",
  "RunCallList", "RunCallUsage", "RunCallAttempt", "RunCallPart", "RunCallMessage", "RunCallTool", "RunCallRequest",
  "RunCallToolResult", "RunCall", "PersonCost",
  "CostReport", "ApiVersion", "AppBuild", "Health", "HqTcp", "HqStatus",
  "PairCodeRequest", "PairCode", "PairRequest", "BrowserSession", "HqLoginRequest", "HireRequest",
  "HireResponse", "ApiError", "AnswerRequest", "SideChatRequest", "SendBackRequest", "ProfileWriteRequest",
  "VersionConflict", "ProfileManagerRequest",
  "AddDeviceRequest", "LoginRequest", "SetPasswordRequest", "Connection", "ConnectionList", "ModelOption",
  "ModelList", "SetModelRequest", "AddConnectionRequest", "SetDefaultConnectionRequest", "StartLoginRequest",
  "ConnectionLogin", "OfficeInfo", "MessageText", "ModelName", "Rule", "RuleFileError", "RuleList", "RemoveRuleRequest",
  "RulePattern", "Instrument", "InstrumentOutput", "InstrumentRemoved", "InstrumentKeysRequest", "InstrumentSizeRequest",
  "InstrumentScreen", "BackgroundCall", "BackgroundCalls", "CancelBackgroundRequest", "CancelBackgroundReply",
]

/** The zod schema exported under `name`. */
function schema(name: string): z.ZodType {
  return (Schemas as Record<string, z.ZodType>)[name]
}

/** The JSON files in `dir`, by file stem, sorted. */
function stems(dir: URL): string[] {
  return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort()
}

/** The parsed JSON of `<stem>.json` in `dir`. */
function load(dir: URL, stem: string): unknown {
  return JSON.parse(readFileSync(new URL(`${stem}.json`, dir), "utf8"))
}

/** The exported object schemas, by name. */
function objects(): [string, z.ZodObject][] {
  return NAMES.map((name): [string, z.ZodType] => [name, schema(name)])
    .filter((entry): entry is [string, z.ZodObject] => entry[1] instanceof z.ZodObject)
}

/** The keys of `object` a value must carry: those without a default. */
function required(object: z.ZodObject): string[] {
  return Object.entries(object.shape).filter(([, field]) => !(field instanceof z.ZodDefault)).map(([key]) => key)
}

/** Every `src/schemas/*.ts` file as a `[file, text]` pair. */
function sources(): [string, string][] {
  return readdirSync(SOURCES).filter((f) => f.endsWith(".ts"))
    .map((f) => [f, readFileSync(new URL(f, SOURCES), "utf8")])
}

/** The value at `path` inside `data`. */
function valueAt(data: unknown, path: (string | number)[]): unknown {
  return path.reduce<unknown>((at, key) => (at as Record<string | number, unknown>)[key], data)
}

/** A copy of `data` with the value at `path` set to `value`. */
function withValue(data: unknown, path: (string | number)[], value: unknown): unknown {
  const copy = structuredClone(data)
  const parent = valueAt(copy, path.slice(0, -1)) as Record<string | number, unknown>
  parent[path.at(-1)!] = value
  return copy
}

test.each(stems(FIXTURES))("fixture validates [%s]", (stem) => {
  const result = schema(stem).safeParse(load(FIXTURES, stem))
  expect(result.error).toBeUndefined()
  expect(result.success).toBe(true)
})

test("there are invalid fixtures", () => {
  expect(stems(INVALID).length).toBeGreaterThan(0)
  // An empty valid folder would make the test.each above run nothing.
  expect(stems(FIXTURES).length).toBeGreaterThan(0)
})

// invalid/<Def>.<case>.json
test.each(stems(INVALID))("schema rejects [%s]", (stem) => {
  const def = stem.split(".", 1)[0]
  expect(schema(def).safeParse(load(INVALID, stem)).success).toBe(false)
})

test("every def has a zod schema of the same name", () => {
  const exported = Object.keys(Schemas).filter((name) => schema(name) instanceof z.ZodType)
  expect(exported.sort()).toEqual([...NAMES].sort())
})

test.each(NAMES)("schema is valid [%s]", (name) => {
  expect(() => z.toJSONSchema(schema(name))).not.toThrow()
})

test("objects are closed and have no format", () => {
  expect(objects().filter(([, object]) => !(object.def.catchall instanceof z.ZodNever)).map(([name]) => name))
    .toEqual([])
  expect(NAMES.filter((name) => /"format"|"\$id"/.test(JSON.stringify(z.toJSONSchema(schema(name))))))
    .toEqual([])
})

const ENTITIES = [
  "Company", "Person", "Group", "Asset", "WorkItem", "Comment", "Session", "Message", "Permission", "Question",
  "Profile", "ProfileProposal", "Event", "LiveEvent", "Instrument",
]

test("every entity has a fixture", () => {
  expect(stems(FIXTURES)).toEqual(expect.arrayContaining(ENTITIES))
})

const BODIES = [
  "CreateSessionRequest", "PromptRequest", "Ack", "CostCapRequest", "RepoIssue", "HireRequest", "HireResponse",
  "ApiError", "AnswerRequest", "SideChatRequest", "SendBackRequest", "ProfileWriteRequest", "VersionConflict",
  "ProfileManagerRequest", "AddDeviceRequest", "LoginRequest",
  "SetPasswordRequest", "Connection", "ConnectionList", "ModelOption", "ModelList", "SetModelRequest",
  "SetModeRequest", "AddConnectionRequest", "SetDefaultConnectionRequest", "StartLoginRequest", "ConnectionLogin",
  "CompanyView", "CostReport", "Health", "HqStatus", "PairCodeRequest", "PairCode", "PairRequest", "BrowserSession",
  "HqLoginRequest", "CompanyTree", "CompanyFile", "RunPage", "RunDetail", "RunNodePage", "RunNodeDetail", "RunNodeView",
  "RunLoading", "RunEventPage",
  "RunEvent", "RunCallList", "RunCall", "OfficeInfo", "RuleList", "RemoveRuleRequest", "InstrumentKeysRequest",
  "InstrumentSizeRequest", "InstrumentScreen", "MessagePage", "SetDeliveryRequest", "DeliveryReply", "StartSopRequest",
  "NewSopRequest", "SopForm", "ThreadInboxes", "InterruptRequest", "BackgroundCalls", "CancelBackgroundRequest",
  "CancelBackgroundReply",
]

test("every route body has a fixture", () => {
  expect(stems(FIXTURES)).toEqual(expect.arrayContaining(BODIES))
})

test("optional fields default", () => {
  // Every optional field has a default (null when nothing else fits), so a parsed value is always complete.
  const optional = objects().flatMap(([name, object]) =>
    Object.entries(object.shape).filter(([, field]) => field instanceof z.ZodOptional)
      .map(([key]) => `${name}.${key}`))
  expect(optional).toEqual([])
  expect(sources().filter(([, text]) => text.includes(".optional(")).map(([file]) => file)).toEqual([])
})

test("harness session fields exist", () => {
  expect(Schemas.Question.shape.source.options).toContain("harness")
  expect(Object.keys(Schemas.Session.shape)).toEqual(
    expect.arrayContaining(["harness_model", "harness_turn_id", "harness_usage", "parent_session_id"]))
  expect(Object.keys(Schemas.Message.shape)).toContain("author")
  expect(Object.keys(Schemas.QuestionPage.shape)).toContain("secret")
})

test("a discussion entry names the person who said it, and one stored without an author still reads", () => {
  const said = { role: "user" as const, author: "lan", text: "why?" }
  expect(Schemas.DiscussionEntry.parse(said)).toEqual(said)
  expect(Schemas.DiscussionEntry.parse({ role: "user", text: "why?" })).toEqual({ role: "user", author: null, text: "why?" })
  expect(Schemas.DiscussionEntry.safeParse({ ...said, author: "lan. The CEO" }).success).toBe(false)
})

test("an instrument session is the child of the chat that drives it, and no other session is one", () => {
  const base = {
    id: "01JA1H0000000000000000000A", person: "minh", harness: "codex", office: "mac", cwd: "/w",
    repo_commit: "c0ffee".repeat(7).slice(0, 40), status: "idle", created_at: "2026-11-20T00:00:00.000Z",
    updated_at: "2026-11-20T00:00:00.000Z",
  }
  expect(Schemas.Session.parse({ ...base, kind: "main" }).instrument_of).toBeNull()
  const child = Schemas.Session.parse({ ...base, kind: "instrument", instrument_of: "01JA1H0000000000000000000B" })
  expect([child.kind, child.instrument_of]).toEqual(["instrument", "01JA1H0000000000000000000B"])
})

test("an SOP thread is a session of kind sop, named for its SOP, holding the inputs it started with", () => {
  const base = {
    id: "01JA1H0000000000000000000A", person: "minh", harness: "yian", office: "mac", cwd: "/w",
    repo_commit: "c0ffee".repeat(7).slice(0, 40), status: "idle", created_at: "2026-11-20T00:00:00.000Z",
    updated_at: "2026-11-20T00:00:00.000Z",
  }
  const sop = { name: "issue-to-pr", inputs: { issue: 12, repo: "acme/app" } }
  const thread = Schemas.Session.parse({ ...base, kind: "sop", name: "issue-to-pr r1", sop })
  expect([thread.kind, thread.name, thread.sop]).toEqual(["sop", "issue-to-pr r1", sop])
  // Any other session has neither.
  expect(Schemas.Session.parse({ ...base, kind: "main" })).toMatchObject({ name: null, sop: null })
  for (const bad of [{ name: "../x", inputs: {} }, { name: "x" }, { name: "x", inputs: {}, flow: "x.yaml" }])
    expect(Schemas.Session.safeParse({ ...base, kind: "sop", sop: bad }).success).toBe(false)
})

test("an ask thread is a session of kind ask, naming the question it answers and the cap tree it spends from", () => {
  const base = {
    id: "01JA1H0000000000000000000A", person: "kai", harness: "yian", office: "mac", cwd: "/w",
    repo_commit: "c0ffee".repeat(7).slice(0, 40), status: "queued", created_at: "2026-11-20T00:00:00.000Z",
    updated_at: "2026-11-20T00:00:00.000Z",
  }
  const thread = Schemas.Session.parse({
    ...base, kind: "ask", question_id: "01JA1H0000000000000000000Q", cap_session_id: "01JA1H0000000000000000000B",
    opened_by: "ngoc",
  })
  expect([thread.kind, thread.question_id, thread.cap_session_id, thread.name, thread.sop]).toEqual([
    "ask", "01JA1H0000000000000000000Q", "01JA1H0000000000000000000B", null, null,
  ])
})

test("a session names the root of the cap tree it spends from, or none when it has its own cap", () => {
  const base = {
    id: "01JA1H0000000000000000000A", person: "minh", harness: "yian", office: "mac", cwd: "/w",
    repo_commit: "c0ffee".repeat(7).slice(0, 40), status: "idle", kind: "sop", created_at: "2026-11-20T00:00:00.000Z",
    updated_at: "2026-11-20T00:00:00.000Z",
  }
  expect(Schemas.Session.parse(base).cap_session_id).toBeNull()
  const root = "01JA1H0000000000000000000B"
  expect(Schemas.Session.parse({ ...base, cap_session_id: root }).cap_session_id).toBe(root)
  expect(Schemas.Session.safeParse({ ...base, cap_session_id: "../x" }).success).toBe(false)
})

test("an SOP thread names the thread it was started from, and an employee's start keeps the key of its call", () => {
  const base = {
    id: "01JA1H0000000000000000000A", person: "minh", harness: "yian", office: "mac", cwd: "/w",
    repo_commit: "c0ffee".repeat(7).slice(0, 40), status: "queued", kind: "sop", created_at: "2026-11-20T00:00:00.000Z",
    updated_at: "2026-11-20T00:00:00.000Z",
  }
  expect(Schemas.Session.parse(base)).toMatchObject({ start_key: null, started_from: null })
  const from = { session_id: "01JA1H0000000000000000000B", run_id: "01JA1H0000000000000000000C", node_id: "work" }
  const key = "01JA1H0000000000000000000C/work/1/0"
  expect(Schemas.Session.parse({ ...base, start_key: key, started_from: from })).toMatchObject({
    start_key: key,
    started_from: { ...from, trusted: false },
  })
  // A start typed in a thread names no node.
  expect(Schemas.Session.parse({ ...base, started_from: { ...from, node_id: null } }).started_from!.node_id).toBeNull()
  // A start that took no trust from its thread unless it says so.
  expect(Schemas.Session.parse({ ...base, started_from: from }).started_from!.trusted).toBe(false)
  expect(Schemas.Session.parse({ ...base, started_from: { ...from, trusted: true } }).started_from!.trusted).toBe(true)
  for (const bad of [{ ...from, session_id: "../x" }, { run_id: from.run_id, node_id: null }, { ...from, extra: 1 }])
    expect(Schemas.Session.safeParse({ ...base, started_from: bad }).success).toBe(false)
  expect(Schemas.Session.safeParse({ ...base, start_key: "" }).success).toBe(false)
})

test("an SOP thread keeps its result once it ends, when its starter got it, and when its person dismissed it", () => {
  const base = {
    id: "01JA1H0000000000000000000A", person: "minh", harness: "yian", office: "mac", cwd: "/w",
    repo_commit: "c0ffee".repeat(7).slice(0, 40), status: "ended", kind: "sop", created_at: "2026-11-20T00:00:00.000Z",
    updated_at: "2026-11-20T00:00:00.000Z",
  }
  expect(Schemas.Session.parse(base)).toMatchObject({ result: null, result_delivered_at: null, result_dismissed_at: null })
  const at = "2026-11-20T01:00:00.000Z"
  const ended = { ...base, result: "Done.", result_delivered_at: at, result_dismissed_at: at }
  expect(Schemas.Session.parse(ended)).toMatchObject({ result: "Done.", result_delivered_at: at, result_dismissed_at: at })
  // At most 64 KiB, which the office cuts it to.
  expect(SOP_RESULT_BYTES).toBe(64 * 1024)
  expect(Schemas.Session.safeParse({ ...base, result: "x".repeat(64 * 1024) }).success).toBe(true)
  expect(Schemas.Session.safeParse({ ...base, result: "x".repeat(64 * 1024 + 1) }).success).toBe(false)
  for (const field of ["result_delivered_at", "result_dismissed_at"])
    expect(Schemas.Session.safeParse({ ...base, [field]: "yesterday" }).success).toBe(false)
})

test("a session records who ended it, who last pressed Esc on it and when, and who dismissed its result", () => {
  const base = {
    id: "01JA1H0000000000000000000A", person: "minh", harness: "yian", office: "mac", cwd: "/w",
    repo_commit: "c0ffee".repeat(7).slice(0, 40), status: "ended", kind: "sop", created_at: "2026-11-20T00:00:00.000Z",
    updated_at: "2026-11-20T00:00:00.000Z",
  }
  const none = { ended_by: null, interrupted_by: null, interrupted_at: null, result_dismissed_by: null }
  expect(Schemas.Session.parse(base)).toMatchObject(none)
  const at = "2026-11-20T01:00:00.000Z"
  const acted = { ended_by: "ngoc", interrupted_by: "lan", interrupted_at: at, result_dismissed_by: "lan" }
  expect(Schemas.Session.parse({ ...base, ...acted })).toMatchObject(acted)
  for (const field of ["ended_by", "interrupted_by", "result_dismissed_by"])
    expect(Schemas.Session.safeParse({ ...base, [field]: "not a handle" }).success).toBe(false)
  expect(Schemas.Session.safeParse({ ...base, interrupted_at: "yesterday" }).success).toBe(false)
})

test("a message carries text, or a value for an SOP thread's typed inbox, which it names", () => {
  expect(Schemas.PromptRequest.parse({ text: "hi" })).toEqual({ text: "hi", inbox: null, value: null, attachments: [] })
  expect(Schemas.PromptRequest.parse({ text: "hi", inbox: "messages" }).inbox).toBe("messages")
  const approval = { inbox: "approvals", value: { ok: true } }
  expect(Schemas.PromptRequest.parse(approval)).toEqual({ text: null, ...approval, attachments: [] })
  // A null is a value too, as an Optional item is.
  expect(Schemas.PromptRequest.parse({ inbox: "maybe", value: null }))
    .toEqual({ text: null, inbox: "maybe", value: null, attachments: [] })
  for (const bad of [{}, { value: 1 }, { text: null }, { inbox: "", value: 1 }, { inbox: "x".repeat(129), value: 1 }])
    expect(Schemas.PromptRequest.safeParse(bad).success).toBe(false)
})

test("a message may carry images alone, at most 20, each with its data and mime and maybe a name", () => {
  const shot = { data: "iVBORw0KGgo=", mime: "image/png", name: "shot.png" }
  expect(Schemas.PromptRequest.parse({ attachments: [shot] }))
    .toEqual({ text: null, inbox: null, value: null, attachments: [shot] })
  const bare = { data: "R0lGODlh", mime: "image/gif" }
  expect(Schemas.PromptRequest.parse({ text: "see", attachments: [bare] }).attachments).toEqual([{ ...bare, name: null }])
  expect(Schemas.PromptRequest.parse({ attachments: Array(MAX_ATTACHMENTS).fill(bare) }).attachments)
    .toHaveLength(20)
  for (const bad of [
    { attachments: [] },
    { attachments: Array(MAX_ATTACHMENTS + 1).fill(bare) },
    { attachments: [{ ...bare, data: "" }] },
    { attachments: [{ ...bare, mime: "" }] },
    { attachments: [{ ...bare, name: "" }] },
    { attachments: [{ ...bare, name: "x".repeat(256) }] },
    { attachments: [{ ...bare, path: "/tmp/shot.png" }] },
    { attachments: [{ mime: "image/png" }] },
  ])
    expect(Schemas.PromptRequest.safeParse(bad).success).toBe(false)
})

test("a file part may give its name and size, or say its file is missing", () => {
  const part = { id: "f1", type: "file" as const, path: "media/ab.png", mime: "image/png" }
  expect(Schemas.FilePart.parse(part)).toEqual({ ...part, name: null, size: null, missing: false })
  const full = { ...part, name: "shot.png", size: 2048, missing: true }
  expect(Schemas.FilePart.parse(full)).toEqual(full)
  for (const bad of [{ size: -1 }, { size: 1.5 }, { missing: "yes" }, { name: 7 }])
    expect(Schemas.FilePart.safeParse({ ...part, ...bad }).success).toBe(false)
})

test("a person's network is a boolean or a host list, the list's fields defaulted, its hosts left to lint", () => {
  expect(Schemas.PersonPermissions.parse({ network: true }).network).toBe(true)
  expect(Schemas.PersonPermissions.parse({ network: {} }).network).toEqual({ hosts: [], localhost: false, ask: false })
  const list = { hosts: ["registry.npmjs.org", "*.github.com", "https://not.a.host/"], localhost: true, ask: true }
  expect(Schemas.PersonPermissions.parse({ network: list }).network).toEqual(list)
  for (const network of ["yes", ["a.b"], { hosts: "a.b" }, { hosts: [], localhost: "yes" }, { ask: 1 }, { hosts: [], ports: [] }])
    expect(Schemas.PersonPermissions.safeParse({ network }).success).toBe(false)
})

test("a person's permissions let them write nothing and list no extra folder by default", () => {
  const filesystem = {
    read: "workspace" as const, write: "none" as const, allow_read: [], allow_write: [], deny_read: [],
  }
  expect(Schemas.PersonPermissions.parse({})).toEqual({ filesystem, network: false, mcp_servers: [] })
  expect(Schemas.PersonPermissions.parse({ filesystem: {} })).toEqual({ filesystem, network: false, mcp_servers: [] })
})

test("a person's permissions say whether they write the project folder, and list extra folders to read or write", () => {
  const filesystem = {
    read: "system" as const, write: "workspace" as const,
    allow_read: ["~/.cargo"], allow_write: ["/data/shared"], deny_read: ["~/notes"],
  }
  expect(Schemas.PersonPermissions.parse({ filesystem }).filesystem).toEqual(filesystem)
  // The office's lint checks the path, so a person whose path is wrong still loads.
  expect(Schemas.PersonPermissions.parse({ filesystem: { allow_write: ["envs/ml"] } }).filesystem.allow_write)
    .toEqual(["envs/ml"])
  for (const bad of [{ read: "none" }, { read: true }, { deny_read: "~/x" }, { write: "system" }, { write: true }, { allow_read: "~/x" }, { allow_write: [{ path: "/x" }] }, { allow_exec: [] }])
    expect(Schemas.PersonPermissions.safeParse({ filesystem: bad }).success).toBe(false)
})

test("a company hides no extra path by default, and may list some", () => {
  const company = { name: "acme", ceo: "ngocbh" }
  expect(Schemas.Company.parse(company).sandbox).toEqual({ deny_read: [] })
  const sandbox = { deny_read: ["~/.config/acme"] }
  expect(Schemas.Company.parse({ ...company, sandbox }).sandbox).toEqual(sandbox)
  for (const bad of [{ deny_read: "~/x" }, { allow_read: [] }, null])
    expect(Schemas.Company.safeParse({ ...company, sandbox: bad }).success).toBe(false)
})

test.each([
  ["sandbox", "workspace-write"],
  ["folders", [{ path: "~/.cargo", access: "read" }]],
])("permissions with the removed key %s are refused", (key, value) => {
  const policy = { filesystem: { write: "workspace", allow_read: ["~/.cargo"] }, network: false, mcp_servers: ["github"] }
  expect(Schemas.PersonPermissions.safeParse(policy).success).toBe(true)
  expect(Schemas.PersonPermissions.safeParse({ ...policy, [key]: value }).success).toBe(false)
})

test("a person's permissions allow the owner's MCP servers by name, none by default", () => {
  expect(Schemas.PersonPermissions.parse({ mcp_servers: ["github", "linear"] }).mcp_servers).toEqual(["github", "linear"])
  // The office's lint checks each name, so a person whose name is wrong still loads.
  expect(Schemas.PersonPermissions.parse({ mcp_servers: ["a b"] }).mcp_servers).toEqual(["a b"])
  for (const mcp_servers of ["github", [1], [{ name: "github" }]])
    expect(Schemas.PersonPermissions.safeParse({ mcp_servers }).success).toBe(false)
})

test("an SOP names its flow, and a name that defaults to the flow file's stem; it has no gate", () => {
  expect(Schemas.Sop.parse({ flow: "../../shared/flows/issue-to-pr.yaml" })).toEqual({
    flow: "../../shared/flows/issue-to-pr.yaml",
    name: null,
  })
  expect(Schemas.Sop.parse({ flow: "x.yaml", name: "triage_2" }).name).toBe("triage_2")
  expect(Schemas.Sop.safeParse({ flow: "x.yaml", gate: false }).success).toBe(false)
  expect(sopName({ flow: "../../shared/flows/drive_harness.yaml" })).toBe("drive_harness")
  expect(sopName({ flow: "sops/release.yml", name: null })).toBe("release")
  expect(sopName({ flow: "x.yaml", name: "ship-it" })).toBe("ship-it")
  // The stem as it is, whatever it holds: lint asks for a name when it isn't one.
  expect(sopName({ flow: "flows/Issue To PR.v2.yaml" })).toBe("Issue To PR.v2")
  expect(sopName({ flow: "noext" })).toBe("noext")
})

test("an SOP's name is a folder name: lowercase letters and digits, with single - or _ between them", () => {
  for (const name of ["a", "issue-to-pr", "drive_harness", "v2", "a-b_c", "x".repeat(64)])
    expect(Schemas.SopName.safeParse(name).success).toBe(true)
  for (const name of ["", "-a", "a-", "a--b", "a__b", "A", "a.b", "..", "../x", "a/b", "a b", "é", "x".repeat(65)])
    expect(Schemas.SopName.safeParse(name).success).toBe(false)
  expect(Schemas.Sop.safeParse({ flow: "x.yaml", name: "../people" }).success).toBe(false)
})

test("a session has a mode, auto by default, and a mode request takes only auto, default, ask or dontAsk", () => {
  expect(Schemas.Session.shape.mode.parse(undefined)).toBe("auto")
  for (const mode of ["auto", "default", "ask", "dontAsk"])
    expect(Schemas.SetModeRequest.safeParse({ mode }).success).toBe(true)
  expect(Schemas.SetModeRequest.safeParse({ mode: "yolo" }).success).toBe(false)
  expect(Schemas.SetModeRequest.safeParse({ mode: "dontask" }).success).toBe(false)
})

test("a delivery request takes only steer or queue", () => {
  for (const delivery of ["steer", "queue"]) expect(Schemas.SetDeliveryRequest.safeParse({ delivery }).success).toBe(true)
  for (const delivery of ["cancel", "Steer", null]) {
    expect(Schemas.SetDeliveryRequest.safeParse({ delivery }).success).toBe(false)
  }
  expect(Schemas.SetDeliveryRequest.safeParse({}).success).toBe(false)
})

test("an Esc names the newest message its view shows, or none", () => {
  expect(Schemas.InterruptRequest.parse({})).toEqual({ seen: null })
  expect(Schemas.InterruptRequest.parse({ seen: "R1:000000000012" })).toEqual({ seen: "R1:000000000012" })
  for (const seen of ["", "x".repeat(257), 12]) expect(Schemas.InterruptRequest.safeParse({ seen }).success).toBe(false)
  expect(Schemas.InterruptRequest.safeParse({ seen: null, standing: true }).success).toBe(false)
})

test("a chat's background calls each have a handle and a label, and a cancel says how many it cancelled", () => {
  const call = { handle: "R1:bg:1", label: "shell 1 cmd 2" }
  expect(Schemas.BackgroundCalls.parse({ calls: [call] })).toEqual({ calls: [call] })
  expect(Schemas.BackgroundCalls.parse({ calls: [] })).toEqual({ calls: [] })
  for (const bad of [{}, { calls: [{ handle: "", label: "x" }] }, { calls: [{ ...call, inbox: "messages" }] }])
    expect(Schemas.BackgroundCalls.safeParse(bad).success).toBe(false)
  expect(Schemas.CancelBackgroundReply.parse({ cancelled: 0 })).toEqual({ cancelled: 0 })
  for (const cancelled of [-1, 1.5, "2", null])
    expect(Schemas.CancelBackgroundReply.safeParse({ cancelled }).success).toBe(false)
})

test("a cancel names the calls its first press listed, or none for every open one", () => {
  expect(Schemas.CancelBackgroundRequest.parse({})).toEqual({ handles: null })
  const handles = ["R1/reply/1/0", "R1/reply/2/1"]
  expect(Schemas.CancelBackgroundRequest.parse({ handles })).toEqual({ handles })
  const bad = [{ handles: [] }, { handles: [""] }, { handles: "R1/reply/1/0" }, { handles: Array(65).fill("h") }, { all: true }]
  for (const body of bad) expect(Schemas.CancelBackgroundRequest.safeParse(body).success).toBe(false)
})

test("a start of an SOP thread names the SOP by its folder name and takes inputs, none by default", () => {
  expect(Schemas.StartSopRequest.parse({ sop: "issue-to-pr" })).toEqual({ sop: "issue-to-pr", inputs: {} })
  const inputs = { issue: 12, repo: "acme/app" }
  expect(Schemas.StartSopRequest.parse({ sop: "issue-to-pr", inputs }).inputs).toEqual(inputs)
  // No name, a name that isn't a folder's, inputs that aren't an object, or a field the route doesn't take.
  const bad = [{}, { sop: "../x" }, { sop: "x", inputs: [1] }, { sop: "x", inputs: "a" }, { sop: "x", flow: "y" }]
  for (const body of bad) expect(Schemas.StartSopRequest.safeParse(body).success).toBe(false)
})

test("a start from the home screen names the folder and its mode too, and a form or an inbox carries its JSON Schema as given", () => {
  expect(Schemas.NewSopRequest.parse({ sop: "issue-to-pr", cwd: "/w" })).toEqual({
    sop: "issue-to-pr",
    inputs: {},
    cwd: "/w",
    mode: "auto",
  })
  for (const mode of ["auto", "default", "ask", "dontAsk"] as const) {
    expect(Schemas.NewSopRequest.parse({ sop: "x", cwd: "/w", mode }).mode).toBe(mode)
  }
  const wrong = [{ sop: "x" }, { sop: "x", cwd: "" }, { sop: "x", cwd: "/w", session: "s" }, { sop: "x", cwd: "/w", mode: "yolo" }]
  for (const body of [...wrong, { sop: "x", cwd: "/w", mode: null }]) {
    expect(Schemas.NewSopRequest.safeParse(body).success).toBe(false)
  }
  const inputs = { $defs: { change: { type: "object" } }, properties: { change: { $ref: "#/$defs/change" } }, type: "object" }
  expect(Schemas.SopForm.parse({ name: "review", inputs })).toEqual({ name: "review", description: null, inputs })
  expect(Schemas.ThreadInboxes.parse({ inboxes: [{ name: "messages", takes: "text" }] })).toEqual({
    message: null,
    inboxes: [{ name: "messages", takes: "text", items: null }],
  })
  expect(Schemas.ThreadInbox.safeParse({ name: "verdicts", takes: "json" }).success).toBe(false)
})

test("a question names who may answer it, and comes only from the sources the office serves", () => {
  const base = {
    id: "01JA1Q0000000000000000000A", session_id: "01JA1S0000000000000000000A", run_id: "run-1", node_id: null,
    source: "ask_question", asker: "minh", addressee: "ngoc", question: "Which?", status: "open",
    created_at: "2026-11-17T00:00:00.000Z", updated_at: "2026-11-17T00:00:00.000Z",
  }
  const parsed = Schemas.Question.parse(base)
  expect([parsed.addressee, parsed.addressee_session, parsed.fallback_note]).toEqual(["ngoc", null, null])
  const { addressee: _, ...nobody } = base
  expect(Schemas.Question.safeParse(nobody).success).toBe(false)
  expect(Schemas.Question.safeParse({ ...base, addressee: null }).success).toBe(false)
  for (const source of ["ask_user", "ask_manager"]) expect(Schemas.Question.safeParse({ ...base, source }).success).toBe(false)
  expect(Schemas.Question.safeParse({ ...base, addressee_session: "not-a-ulid" }).success).toBe(false)
  expect(parsed.asked_to).toBeNull()
  for (const to of ["manager", "starter", "@kai"]) expect(Schemas.Question.parse({ ...base, asked_to: to }).asked_to).toBe(to)
  for (const to of ["kai", "@", "@Kai", "boss", ""]) expect(Schemas.Question.safeParse({ ...base, asked_to: to }).success).toBe(false)
  // A question to a starter chat says when its run got it.
  expect(parsed.delivered_at).toBeNull()
  const at = "2026-12-01T00:00:00.000Z"
  expect(Schemas.Question.parse({ ...base, asked_to: "starter", delivered_at: at }).delivered_at).toBe(at)
  expect(Schemas.Question.safeParse({ ...base, delivered_at: "yesterday" }).success).toBe(false)
})

test("a question may be an approval card, holding what it would allow", () => {
  const base = {
    id: "01JA1Q0000000000000000000A", session_id: "01JA1S0000000000000000000A", run_id: "run-1", node_id: null,
    asker: "minh", addressee: "ngoc", question: "ls", status: "open", created_at: "2026-11-17T00:00:00.000Z",
    updated_at: "2026-11-17T00:00:00.000Z",
  }
  const card = Schemas.Question.parse({
    ...base,
    source: "approval",
    approval: { kind: "command", tool: "shell", action: "ls", reason: "Ask mode" },
  })
  expect(card.approval).toEqual({
    kind: "command", tool: "shell", action: "ls", args: {}, why: "", reason: "Ask mode", rules: [], partial: false,
    into: null, target: null, calls: null, files: null,
  })
  expect(Schemas.Question.parse({ ...base, source: "ask_question" }).approval).toBeNull()
  expect(Schemas.Approval.safeParse({ kind: "command", tool: "shell", action: "ls", reason: "", extra: 1 }).success)
    .toBe(false)
  expect(Schemas.Approval.safeParse({ kind: "file", tool: "shell", action: "ls", reason: "" }).success).toBe(false)
  // A tool card holds a model's call of any other tool, by the name the model sees, and offers tool rules.
  const action = 'crm_quote {"amount":5}'
  const tool = { kind: "tool" as const, tool: "crm_quote", action, reason: "Ask mode", rules: ["module crm quote"] }
  expect(Schemas.Approval.parse({ ...tool, args: { amount: 5 } })).toEqual({
    ...tool, args: { amount: 5 }, why: "", partial: false, into: null, target: null, calls: null, files: null,
  })
  // What the call acts on, as its tool's gate target says: a JSON object, or null.
  const target = { run: "r1", call: "r1/agent/3/0" }
  expect(Schemas.Approval.parse({ ...tool, target }).target).toEqual(target)
  expect(Schemas.Approval.safeParse({ ...tool, target: "r1" }).success).toBe(false)
  expect(Schemas.Approval.safeParse({ ...tool, target: [1] }).success).toBe(false)
  // A host card holds a host the agent's commands reach, and no yian call.
  const host = { kind: "host" as const, tool: "network", action: "a.com", reason: "not listed", rules: ["a.com"] }
  const held = Schemas.Question.parse({ ...base, source: "approval", call_id: null, approval: host })
  expect([held.call_id, held.approval?.kind, held.approval?.rules]).toEqual([null, "host", ["a.com"]])
  // What deny rules are weighed against at a Yes: each call's words, null for one that isn't known.
  const calls = [["flow", "priced"], ["host", null, "merge"]]
  expect(Schemas.Approval.parse({ ...tool, calls }).calls).toEqual(calls)
  expect(Schemas.Approval.safeParse({ ...tool, calls: ["flow priced"] }).success).toBe(false)
})

test("a rule has a source, and a rules list names the files that don't load", () => {
  const rule = { effect: "allow", kind: "command", pattern: "git status *" } as const
  for (const source of ["session", "agent", "company"] as const)
    expect(Schemas.Rule.parse({ ...rule, source })).toEqual({ ...rule, source, by: null, at: null, note: null })
  // A rule is on commands, typed input, or tool calls by their source's words.
  for (const [kind, pattern] of [["input", "y"], ["tool", "module crm quote"], ["tool", "mcp github *"]] as const)
    expect(Schemas.Rule.parse({ effect: "deny", kind, pattern, source: "agent" }).kind).toBe(kind)
  expect(Schemas.Rule.safeParse({ ...rule, source: "agent", kind: "file" }).success).toBe(false)
  expect(Schemas.Rule.safeParse({ ...rule, source: "everywhere" }).success).toBe(false)
  expect(Schemas.Rule.safeParse({ ...rule, source: "agent", pattern: "" }).success).toBe(false)
  expect(Schemas.Rule.safeParse({ ...rule, source: "agent", effect: "maybe" }).success).toBe(false)
  expect(Schemas.Rule.parse({ ...rule, source: "session", note: "fix it first" }).note).toBe("fix it first")
  expect(Schemas.RuleList.parse({ rules: [] })).toEqual({ rules: [], errors: [] })
  const error = { source: "company", path: "rules.yaml", message: "isn't valid YAML (line 2)" } as const
  expect(Schemas.RuleList.parse({ rules: [], errors: [error] }).errors).toEqual([error])
  expect(Schemas.RuleFileError.safeParse({ ...error, source: "session" }).success).toBe(false)
  // A removal names the rule and its source, and nothing else.
  expect(Schemas.RemoveRuleRequest.parse({ ...rule, source: "agent" })).toEqual({ ...rule, source: "agent" })
  expect(Schemas.RemoveRuleRequest.safeParse({ ...rule, source: "agent", by: "ngocbh" }).success).toBe(false)
})

test.each(["rm  -rf *", " rm *", "rm * ", "rm\t*", "rm *\n", "rm\u00a0*"])(
  "a rule's pattern is words with one space between each [%j]",
  (pattern) => {
    expect(Schemas.RulePattern.safeParse(pattern).success).toBe(false)
    expect(Schemas.Rule.safeParse({ effect: "deny", kind: "command", pattern, source: "agent" }).success).toBe(false)
    expect(ruleWords(pattern)).toBeNull()
  },
)

test("a well-formed pattern's words are what it holds between its spaces", () => {
  expect(ruleWords("git push --force *")).toEqual(["git", "push", "--force", "*"])
  expect(ruleWords("*")).toEqual(["*"])
  // The empty pattern has no words; a rule's pattern can't be empty.
  expect(ruleWords("")).toEqual([])
  expect(Schemas.RulePattern.safeParse("").success).toBe(false)
})

test("a tool part keeps the model's call id, and yian's once the call waited on the office", () => {
  const part = {
    id: "01JA1P0000000000000000000B", type: "tool", call_id: "call_1", tool: "workspace_shell", state: "running",
    input: { command: "ls" },
  }
  expect(Schemas.ToolPart.parse(part).yian_call_id).toBeNull()
  const held = Schemas.ToolPart.parse({ ...part, yian_call_id: "run-1/chat#0/reply/1/0" })
  expect([held.call_id, held.yian_call_id]).toEqual(["call_1", "run-1/chat#0/reply/1/0"])
})

test("a model call's message parts are text, reasoning, refusal, a tool call, a tool result or media", () => {
  const parts = [
    { type: "text", text: "hi" },
    { type: "reasoning", text: "thinking" },
    { type: "refusal", text: "no" },
    { type: "tool_call", id: "c1", name: "lookup", arguments: { topic: "owls" } },
    { type: "tool_result", call_id: "c1", name: "lookup", content: "owls hoot" },
    { type: "media", mime: "image/png" },
  ]
  const message = Schemas.RunCallMessage.parse({ role: "assistant", parts })
  expect(message.parts.map((part) => part.type)).toEqual(["text", "reasoning", "refusal", "tool_call", "tool_result", "media"])
  expect(message.author).toBeNull()
  expect(Schemas.RunCallPart.safeParse({ type: "image", url: "x" }).success).toBe(false)
})

test("a model call's tool result says how the gate let it run, held it and released it", () => {
  const result = Schemas.RunCallToolResult.parse({
    call_id: "c2", name: "save", arguments: { topic: "owls" }, output: "saved", is_error: false, held: true,
    release_note: "approved by @ngocbh",
  })
  expect([result.note, result.closed, result.held, result.release_note]).toEqual([null, null, true, "approved by @ngocbh"])
})

const INSTRUMENTS = [
  "Instrument", "InstrumentOutput", "InstrumentRemoved", "InstrumentKeysRequest", "InstrumentSizeRequest",
  "InstrumentScreen",
]

test("instrument defs have fixtures", () => {
  expect(stems(FIXTURES)).toEqual(expect.arrayContaining(INSTRUMENTS))
  expect(invalidDefs()).toEqual(expect.arrayContaining(INSTRUMENTS))
})

test("an instrument and its output are live events, the output with the byte offset of its first byte", () => {
  const session_id = "01JA1S0000000000000000000A"
  expect(Schemas.LiveEvent.shape.type.options).toEqual(
    [
      "message.updated", "message.removed", "part.updated", "part.delta", "instrument.updated", "instrument.output",
      "instrument.removed",
    ])
  const instrument = load(FIXTURES, "Instrument") as Record<string, unknown>
  expect(Schemas.LiveEvent.parse({ type: "instrument.updated", session_id, data: instrument }).data).toEqual(instrument)
  const output = load(FIXTURES, "InstrumentOutput") as Record<string, unknown>
  expect(Schemas.LiveEvent.parse({ type: "instrument.output", session_id, data: output }).data).toEqual(output)
  // The offset orders the bytes, so a client applies only those past what it has; there is no seq.
  expect(Object.keys(Schemas.InstrumentOutput.shape)).toEqual(["instrument_id", "offset", "data"])
  expect(Schemas.InstrumentOutput.parse({ ...output, offset: 0 }).offset).toBe(0)
  for (const offset of [-1, 1.5, "4096", null])
    expect(Schemas.InstrumentOutput.safeParse({ ...output, offset }).success).toBe(false)
  expect(Schemas.InstrumentOutput.safeParse({ ...output, seq: 1 }).success).toBe(false)
})

test("an instrument is a terminal, a Codex or a Claude Code session, and while waiting says on what", () => {
  const instrument = load(FIXTURES, "Instrument") as Record<string, unknown>
  expect(Schemas.Instrument.shape.kind.options).toEqual(["terminal", "codex", "claude"])
  expect(Schemas.Instrument.shape.profile.options).toEqual(["workspace", "ssh", "harness", "none"])
  // Instruments live in the office's memory, so none is listed after a restart: there is no interrupted one.
  expect(Schemas.Instrument.shape.status.options).toEqual(["starting", "idle", "running", "waiting", "ended", "failed"])
  const { waiting: _, command: __, error: ___, owner_typing: ____, ...bare } = instrument
  expect(Schemas.Instrument.parse(bare)).toMatchObject({ waiting: null, command: null, error: null, owner_typing: false })
  expect(Schemas.Instrument.parse({ ...instrument, owner_typing: true }).owner_typing).toBe(true)
  for (const waiting of ["secret", "approval"] as const)
    expect(Schemas.Instrument.parse({ ...instrument, status: "waiting", waiting }).waiting).toBe(waiting)
  expect(Schemas.Instrument.safeParse({ ...instrument, status: "waiting", waiting: "model" }).success).toBe(false)
})

test("an instrument is driven by a handle, the built-in agent's included", () => {
  const instrument = load(FIXTURES, "Instrument") as Record<string, unknown>
  for (const driver of ["minh", "opencorp"])
    expect(Schemas.Instrument.parse({ ...instrument, driver }).driver).toBe(driver)
  for (const driver of ["Minh", "a_b", "", "@minh"])
    expect(Schemas.Instrument.safeParse({ ...instrument, driver }).success).toBe(false)
})

test("a removed instrument is a live event naming it and its session", () => {
  const removed = load(FIXTURES, "InstrumentRemoved") as Record<string, unknown>
  const event = { type: "instrument.removed", session_id: removed.session_id, data: removed }
  expect(Schemas.LiveEvent.parse(event).data).toEqual(removed)
  expect(required(Schemas.InstrumentRemoved)).toEqual(["id", "session_id"])
  expect(Schemas.InstrumentRemoved.safeParse({ ...removed, status: "ended" }).success).toBe(false)
})

test("a removed message is a live event naming it and its session", () => {
  const removed = load(FIXTURES, "MessageRemoved") as Record<string, unknown>
  const event = { type: "message.removed", session_id: removed.session_id, data: removed }
  expect(Schemas.LiveEvent.parse(event).data).toEqual(removed)
  expect(required(Schemas.MessageRemoved)).toEqual(["id", "session_id"])
  expect(Schemas.MessageRemoved.safeParse({ ...removed, role: "user" }).success).toBe(false)
})

test("an instrument carries its PTY's size, null for pipes", () => {
  const { size: _, ...pipes } = load(FIXTURES, "Instrument") as Record<string, unknown>
  expect(Schemas.Instrument.parse({ ...pipes, interactive: false }).size).toBeNull()
  expect(Schemas.Instrument.parse({ ...pipes, size: { cols: 80, rows: 24 } }).size).toEqual({ cols: 80, rows: 24 })
  for (const size of [{ cols: 0, rows: 24 }, { cols: 80, rows: 0 }, { cols: 80 }, { cols: 80, rows: 24.5 },
    { cols: 80, rows: 24, raw: true }])
    expect(Schemas.Instrument.safeParse({ ...pipes, size }).success).toBe(false)
})

test("a screen says which bytes it holds", () => {
  const screen = Schemas.InstrumentScreen.parse(load(FIXTURES, "InstrumentScreen"))
  expect(required(Schemas.InstrumentScreen)).toEqual(["offset", "end", "data"])
  // The fixture's bytes, base64, are those from `offset` to `end`.
  expect(atob(screen.data).length).toBe(screen.end - screen.offset)
  expect(Schemas.InstrumentScreen.parse({ offset: 0, end: 0, data: "" })).toEqual({ offset: 0, end: 0, data: "" })
  for (const change of [{ offset: -1 }, { end: -1 }, { end: 1.5 }, { data: null }])
    expect(Schemas.InstrumentScreen.safeParse({ ...screen, ...change }).success).toBe(false)
})

test("keys are at most 4096 characters", () => {
  // As typed: Ctrl-C, Enter and escape sequences included.
  for (const data of ["\u0003", "\r", "\u001b[A", "x".repeat(4096)])
    expect(Schemas.InstrumentKeysRequest.parse({ data })).toEqual({ data })
  for (const data of ["", "x".repeat(4097)])
    expect(Schemas.InstrumentKeysRequest.safeParse({ data }).success).toBe(false)
})

test("a size is within a terminal's range", () => {
  for (const size of [{ cols: 10, rows: 4 }, { cols: 80, rows: 24 }, { cols: 1000, rows: 500 }])
    expect(Schemas.InstrumentSizeRequest.parse(size)).toEqual(size)
  for (const size of [{ cols: 9, rows: 24 }, { cols: 1001, rows: 24 }, { cols: 80, rows: 3 }, { cols: 80, rows: 501 },
    { cols: 80.5, rows: 24 }, { cols: 80 }])
    expect(Schemas.InstrumentSizeRequest.safeParse(size).success).toBe(false)
})

const HQ = [
  "CompanyView", "PersonCost", "CostReport", "ApiVersion", "AppBuild", "Health", "HqTcp", "HqStatus",
  "PairCodeRequest", "PairCode", "PairRequest", "BrowserSession", "HqLoginRequest",
]

test("hq defs exist and company updated is an event type", () => {
  expect(Object.keys(Schemas)).toEqual(expect.arrayContaining(HQ))
  expect(Schemas.Event.shape.type.options).toContain("company.updated")
  expect(Schemas.HqStatus.shape.socket_error.parse(undefined)).toBeNull()
})

test("a browser session never carries its secret or password fingerprint", () => {
  const keys = Object.keys(Schemas.BrowserSession.shape)
  for (const key of ["secret", "secret_sha256", "password_fp"]) expect(keys).not.toContain(key)
  expect(Schemas.BrowserSession.shape.via.options).toEqual(["pair", "login"])
})

test("a login request is closed and needs a password", () => {
  expect(Schemas.HqLoginRequest.def.catchall).toBeInstanceOf(z.ZodNever)
  expect(required(Schemas.HqLoginRequest)).toEqual(["handle", "password"])
  expect(Schemas.HqLoginRequest.shape.password.minLength).toBe(1)
})

/** The defs named by the invalid fixtures, `invalid/<Def>.<case>.json`. */
function invalidDefs(): string[] {
  return stems(INVALID).map((stem) => stem.split(".", 1)[0])
}

const SOURCE = ["CommitInfo", "CompanyTreeEntry", "CompanyTree", "CompanyFile"]

test("source defs have fixtures", () => {
  expect(stems(FIXTURES)).toEqual(expect.arrayContaining(SOURCE))
  expect(invalidDefs()).toEqual(expect.arrayContaining(SOURCE))
})

test("source entry types and file states", () => {
  expect(Schemas.CompanyTreeEntry.shape.type.options).toEqual(["file", "folder", "symlink", "submodule"])
  expect(Schemas.CompanyFile.shape.content.options).toEqual(
    ["text", "binary", "too_large", "hidden", "symlink", "submodule"])
  expect(required(Schemas.CompanyFile)).toEqual(["path", "commit", "content"])
  expect(required(Schemas.CompanyTree)).toEqual(["commit", "entries", "truncated", "skipped"])
})

test("a commit names its author without an email", () => {
  expect(required(Schemas.CommitInfo)).toEqual(["id", "subject", "author", "time"])
  expect(Object.keys(Schemas.CommitInfo.shape)).toEqual(["id", "subject", "author", "time"])
  expect(Schemas.CommitInfo.shape.time).toBe(Schemas.Timestamp)
})

const RUNS = [
  "RunSummary", "RunPage", "RunUsage", "RunDetail", "RunNode", "RunDivider", "RunNodePage", "RunNodeValue",
  "RunNodeFailure", "RunNodeDetail", "RunNodeView", "RunEvent", "RunEventPage", "RunUpdated",
]
const RUN_STATUSES = ["running", "waiting", "idle", "finished", "failed", "interrupted"]

test("run defs have fixtures", () => {
  expect(stems(FIXTURES)).toEqual(expect.arrayContaining(RUNS))
  expect(invalidDefs()).toEqual(expect.arrayContaining(RUNS))
})

const LIVE = ["RunLiveRecord", "RunLiveCall", "RunLiveStart", "RunLiveChunk", "RunLiveEnd"]

test("live frames have fixtures", () => {
  expect(stems(FIXTURES)).toEqual(expect.arrayContaining(LIVE))
})

test("run statuses node statuses and log states", () => {
  expect<string[]>(Schemas.RunSummary.shape.status.options).toEqual(RUN_STATUSES)
  expect<string[]>(Schemas.RunUpdated.shape.status.options).toEqual(RUN_STATUSES)
  expect(Schemas.RunNode.shape.status.options).toEqual(
    ["open", "succeeded", "routed", "expanded", "failed", "restarted"])
  expect(Schemas.RunDetail.shape.log_state.options).toEqual(
    ["ok", "missing", "not_started", "unsupported_schema"])
})

test("run updated is an event type", () => {
  expect(Schemas.Event.shape.type.options).toContain("run.updated")
})

test.each([["RunSummary", "reason"], ["RunNode", "error"]] as const)(
  "a reason and a node error are capped at 200 characters [%s]",
  (def, key) => {
    const data = load(FIXTURES, def) as object
    expect(schema(def).safeParse({ ...data, [key]: "x".repeat(200) }).success).toBe(true)
    expect(schema(def).safeParse({ ...data, [key]: "x".repeat(201) }).success).toBe(false)
  },
)

test.each([["RunDetail", Schemas.RunDetail], ["RunNodePage", Schemas.RunNodePage], ["RunEventPage", Schemas.RunEventPage]] as const)(
  "no run page says the log is still being read [%s]",
  (def, page) => {
    for (const key of ["indexing", "bytes_done", "bytes_total"]) {
      expect(Object.keys(page.shape)).not.toContain(key)
      expect(page.safeParse({ ...(load(FIXTURES, def) as object), [key]: 0 }).success).toBe(false)
    }
  },
)

test("a record doesn't say evidence was left out", () => {
  expect(Object.keys(Schemas.RunEvent.shape)).not.toContain("evidence_left_out")
  expect(Schemas.RunEvent.safeParse({ ...(load(FIXTURES, "RunEvent") as object), evidence_left_out: true }).success)
    .toBe(false)
})

test("a node kind is nullable and optional", () => {
  const { kind: _, ...data } = load(FIXTURES, "RunNode") as Record<string, unknown>
  expect(Schemas.RunNode.parse(data).kind).toBeNull()
  expect(Schemas.RunNode.parse({ ...data, kind: null }).kind).toBeNull()
})

// Behaviour: what parsing keeps, fills in and refuses.

test.each(stems(FIXTURES))("fixture round trips [%s]", (stem) => {
  const data = load(FIXTURES, stem)
  expect(schema(stem).parse(data)).toMatchObject(data as object)
})

test.each(stems(FIXTURES))("full dump validates [%s]", (stem) => {
  // A parsed value, defaults and all, is what gets written; it must parse again unchanged.
  const parsed = schema(stem).parse(load(FIXTURES, stem))
  expect(schema(stem).parse(parsed)).toEqual(parsed)
})

const PERSON_CHANGES: Record<string, unknown>[] = [
  { handle: "a_b" }, { manager: "Minh" }, { groups: ["a--b"] }, { id: "minh" }, { colour: "blue" },
  { devices: [{ name: "macbook", token_sha256: HASH.slice(0, -1) }] },
  { devices: [{ name: "macbook", token_sha256: HASH.toUpperCase() }] },
  { devices: [{ name: "Mac Book", token_sha256: HASH }] },
  { devices: [{ name: "macbook", token_sha256: HASH, token: "x" }] },
  { password_hash: "hunter22" }, { password_hash: "" },
]

test.each(PERSON_CHANGES.map((change) => [JSON.stringify(change), change] as const))(
  "generated models keep constraints [%s]",
  (_, change) => {
    const data = load(FIXTURES, "Person") as object
    expect(Schemas.Person.safeParse({ ...data, ...change }).success).toBe(false)
  },
)

test("a person may carry a password hash as a phc string", () => {
  const data = load(FIXTURES, "Person") as object
  expect(Schemas.Person.parse({ ...data, password_hash: PASSWORD_HASH }).password_hash).toBe(PASSWORD_HASH)
  expect(Schemas.Person.parse(data).password_hash).toBeNull()
})

test("a new password has at least 8 characters", () => {
  expect(Schemas.SetPasswordRequest.safeParse({ password: "short" }).success).toBe(false)
  expect(Schemas.SetPasswordRequest.parse({ password: "12345678" }).password).toBe("12345678")
})

test("a device holds only its token hash", () => {
  const devices = [{ name: "macbook", token_sha256: HASH }, { name: "devgpu-1.cluster", token_sha256: HASH }]
  const person = Schemas.Person.parse({ ...(load(FIXTURES, "Person") as object), devices })
  expect(person.devices.map((d) => d.name)).toEqual(["macbook", "devgpu-1.cluster"])
})

test("parts are a discriminated union", () => {
  const data = load(FIXTURES, "Message") as { parts: { type: string }[] }
  data.parts[0].type = "image"
  const issues = Schemas.Message.safeParse(data).error?.issues ?? []
  expect(issues.map((issue) => issue.code)).toEqual(["invalid_union"])
  expect((issues[0] as { note?: string }).note).toBe("No matching discriminator")
})

test("message and part ids may be derived from the run log", () => {
  const data = load(FIXTURES, "Message") as { id: string; parts: { id: string }[] }
  data.id = "01JA1W0000000000000000000A:000000000012"
  data.parts[0].id = "01JA1W0000000000000000000A:chat#0/reply:3"
  const message = Schemas.Message.parse(data)
  expect([message.id, message.parts[0].id]).toEqual(
    ["01JA1W0000000000000000000A:000000000012", "01JA1W0000000000000000000A:chat#0/reply:3"])
  expect(Schemas.Message.safeParse(withValue(data, ["id"], "")).success).toBe(false)
  expect(Schemas.Message.safeParse(withValue(data, ["parts", 0, "id"], "")).success).toBe(false)
})

test("a message says why it was never sent, and is sent by default", () => {
  const data = load(FIXTURES, "Message") as Record<string, unknown>
  expect(Schemas.Message.parse(data).not_sent).toBeNull()
  const why = "the chat ended over its cost cap"
  expect(Schemas.Message.parse({ ...data, not_sent: why }).not_sent).toBe(why)
  expect(Schemas.Message.safeParse({ ...data, not_sent: "" }).success).toBe(false)
})

test("company defaults no longer take idle end", () => {
  expect(Schemas.CompanyDefaults.safeParse({ idle_end: "2h" }).success).toBe(false)
})

test("at most 8 of an employee's SOP threads run at once unless the company sets another limit, of at least 1", () => {
  expect(Schemas.CompanyDefaults.parse({}).max_sop_threads).toBe(8)
  expect(Schemas.CompanyDefaults.parse({ max_sop_threads: 2 }).max_sop_threads).toBe(2)
  for (const bad of [0, 1.5, "8"]) expect(Schemas.CompanyDefaults.safeParse({ max_sop_threads: bad }).success).toBe(false)
})

test("a session waiting for a slot to run is queued", () => {
  expect(Schemas.Session.shape.status.options).toContain("queued")
})

/**
 * One row per pattern site: a valid fixture holding a value at `path` (or given `value` when it holds none),
 * which parses, and a `bad` value there that the pattern refuses. `invalid` lists the invalid fixtures that
 * target the site.
 */
const PATTERNS: {
  site: string; def: string; path: (string | number)[]; value?: string; bad: string; invalid: string[]
}[] = [
  { site: "Id", def: "Group", path: ["id"], bad: "a--b", invalid: ["Group.uppercase-slug"] },
  { site: "Handle", def: "Person", path: ["handle"], bad: "a_b", invalid: [] },
  {
    site: "Ulid", def: "WorkItem", path: ["id"], bad: "01JA1W0000000000000000000U", invalid: ["WorkItem.bad-ulid"],
  },
  { site: "GitId", def: "CommitInfo", path: ["id"], bad: "0123456", invalid: ["CompanyFile.short-commit"] },
  { site: "DeviceName", def: "AddDeviceRequest", path: ["name"], bad: "Mac Book", invalid: [] },
  {
    site: "TokenHash", def: "AddDeviceRequest", path: ["token_sha256"], bad: HASH.toUpperCase(),
    invalid: ["AddDeviceRequest.uppercase-hash"],
  },
  // No valid fixture holds a password hash, so Person.json takes Python's.
  {
    site: "PasswordHash", def: "Person", path: ["password_hash"], value: PASSWORD_HASH, bad: "hunter22",
    invalid: ["Person.password-not-hashed"],
  },
  {
    site: "ConnectionName", def: "SetModelRequest", path: ["connection"], bad: "Office",
    invalid: ["SetModelRequest.uppercase-connection"],
  },
  {
    site: "Timestamp", def: "Comment", path: ["created_at"], bad: "2026-09-29T10:05:00Z",
    invalid: ["Comment.timestamp-without-ms", "Comment.timestamp-not-utc-z"],
  },
  {
    site: "Grant.who", def: "Asset", path: ["grants", 0, "who"], bad: "group:Infra",
    invalid: ["Asset.uppercase-grant-group"],
  },
  {
    site: "CompanyFile.path", def: "CompanyFile", path: ["path"], bad: "/company.yaml",
    invalid: ["CompanyFile.empty-segment", "CompanyFile.leading-slash"],
  },
  {
    site: "CompanyTreeEntry.path", def: "CompanyTree", path: ["entries", 0, "path"], bad: "people/minh/",
    invalid: ["CompanyTreeEntry.trailing-slash"],
  },
  {
    site: "RunDetail.flow_fingerprint", def: "RunDetail", path: ["flow_fingerprint"], bad: "abc",
    invalid: ["RunDetail.short-fingerprint"],
  },
  {
    site: "BrowserLabel", def: "PairRequest", path: ["label"], bad: "Safari\u001b[2J",
    invalid: [
      "PairRequest.control-label",
      "HqLoginRequest.control-label",
      "PairRequest.line-separator-label",
      "HqLoginRequest.line-separator-label",
    ],
  },
  {
    site: "MessageText", def: "PromptRequest", path: ["text"], bad: "  \t",
    invalid: ["PromptRequest.blank-text", "SideChatRequest.nul-text", "ProfileManagerRequest.blank-text"],
  },
  {
    site: "ModelName", def: "SetModelRequest", path: ["model"], bad: " gpt-4o-mini",
    invalid: ["SetModelRequest.padded-model"],
  },
  {
    site: "HireRequest name/title", def: "HireRequest", path: ["name"], bad: "a\nb",
    invalid: ["HireRequest.newline-name", "HireRequest.nul-title", "HireRequest.ansi-name",
      "HireRequest.line-separator-title"],
  },
  {
    site: "SopName", def: "Person", path: ["sops", 0, "name"], bad: "../release",
    invalid: ["Sop.name-not-a-folder"],
  },
  {
    site: "RulePattern", def: "RemoveRuleRequest", path: ["pattern"], bad: "rm  -rf *",
    invalid: ["RemoveRuleRequest.doubled-space", "RuleList.trailing-newline-pattern"],
  },
  // No valid fixture asks a person by name, so Question.json takes one.
  { site: "Question.asked_to", def: "Question", path: ["asked_to"], value: "@kai", bad: "kai", invalid: [] },
]

test("every pattern carries the u flag", () => {
  const text = sources().map(([, source]) => source).join("\n")
  const literals = [...text.matchAll(/\.regex\(\/((?:\\.|[^\/\\\n])+)\/([a-z]*)\)/g)]
  expect(PATTERNS.length).toBe(20)
  // Each `.regex(` site needs its own PATTERNS row.
  expect(text.split(".regex(").length - 1).toBe(PATTERNS.length)
  expect(literals.length).toBe(PATTERNS.length)
  expect(literals.filter(([, , flags]) => !flags.includes("u")).map(([, pattern]) => pattern)).toEqual([])
})

test.each(PATTERNS)("each pattern is checked against the fixtures [$site]", ({ def, path, value, bad, invalid }) => {
  let data = load(FIXTURES, def)
  if (value !== undefined) data = withValue(data, path, value)
  expect(typeof valueAt(data, path)).toBe("string")
  expect(schema(def).safeParse(data).error).toBeUndefined()
  const issues = schema(def).safeParse(withValue(data, path, bad)).error?.issues ?? []
  expect(issues.map((issue) => [issue.code, issue.path])).toEqual([["invalid_format", path]])
  expect(invalid.filter((stem) => schema(stem.split(".", 1)[0]).safeParse(load(INVALID, stem)).success))
    .toEqual([])
})

/** `text` as a JSON string with every character outside printable ASCII escaped, for a test's name. */
function escaped(text: string): string {
  return JSON.stringify(text).replace(/[^\x20-\x7e]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
}

const MESSAGES = ["PromptRequest", "SideChatRequest", "ProfileManagerRequest"] as const
const BLANK_TEXTS = ["", " ", "\n", "\u0000", "  \t", "\u200b", "\ufeff"]

test.each(MESSAGES.flatMap((def) => BLANK_TEXTS.map((text) => [def, escaped(text), text] as const)))(
  "a message needs a character that shows [%s %s]",
  (def, _, text) => {
    expect(schema(def).safeParse({ text }).success).toBe(false)
  },
)

test.each(MESSAGES)("a message is kept as typed [%s]", (def) => {
  // A prompt may name an SOP thread's inbox, or send a value there instead.
  const rest = def === "PromptRequest" ? { inbox: null, value: null, attachments: [] } : {}
  expect(schema(def).parse({ text: "hi " })).toEqual({ text: "hi ", ...rest })
  // A private-use glyph shows in some fonts, so it counts.
  expect(schema(def).parse({ text: "\ue000" })).toEqual({ text: "\ue000", ...rest })
})

const BAD_MODELS = ["", " a", "a ", "a\u0000b", "a\u0085", "\ud800", "x".repeat(257)]
const GOOD_MODELS = ["x".repeat(256), "__proto__", "../..", "my model", "😀"]

/** A model request for `model` on `def`, built from its valid fixture. */
function modelRequest(def: "SetModelRequest" | "CreateSessionRequest", model: unknown): unknown {
  return { ...(load(FIXTURES, def) as object), model }
}

test.each((["SetModelRequest", "CreateSessionRequest"] as const).flatMap((def) =>
  BAD_MODELS.map((model) => [def, escaped(model).slice(0, 20), model] as const)))(
  "a model name is refused [%s %s]",
  (def, _, model) => {
    expect(schema(def).safeParse(modelRequest(def, model)).success).toBe(false)
  },
)

test.each((["SetModelRequest", "CreateSessionRequest"] as const).flatMap((def) =>
  GOOD_MODELS.map((model) => [def, escaped(model).slice(0, 20), model] as const)))(
  "a model name is taken as sent [%s %s]",
  (def, _, model) => {
    expect((schema(def).parse(modelRequest(def, model)) as { model: string }).model).toBe(model)
  },
)

test("a new chat may leave its model to the office", () => {
  const { model: _, ...data } = load(FIXTURES, "CreateSessionRequest") as Record<string, unknown>
  expect(Schemas.CreateSessionRequest.parse(data).model).toBeNull()
  expect(Schemas.CreateSessionRequest.parse({ ...data, model: null }).model).toBeNull()
})

test("a hire's name and title are trimmed and keep Unicode", () => {
  const hire = load(FIXTURES, "HireRequest") as Record<string, unknown>
  const parsed = Schemas.HireRequest.parse({ ...hire, name: "  Nguyễn Văn Tuấn  ", title: "Dev 👩‍💻 lead" })
  expect([parsed.name, parsed.title]).toEqual(["Nguyễn Văn Tuấn", "Dev 👩‍💻 lead"])
  const codes = (name: string, title: string) =>
    Schemas.HireRequest.safeParse({ ...hire, name, title }).error?.issues.map((i) => [i.code, i.path]) ?? []
  expect(codes("a".repeat(100), "x".repeat(200))).toEqual([])
  expect(codes("a".repeat(101), "x".repeat(201))).toEqual([["too_big", ["name"]], ["too_big", ["title"]]])
})

test("a person's tools may list browser, beside the harnesses and github", () => {
  const data = load(FIXTURES, "Person") as object
  expect(Schemas.Person.parse({ ...data, tools: ["claude", "browser"] }).tools).toEqual(["claude", "browser"])
  expect(Schemas.Person.safeParse({ ...data, tools: ["chrome"] }).success).toBe(false)
})
