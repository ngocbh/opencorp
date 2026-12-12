/** What HQ's thread page does: read a session, Stop a thread as its person, dismiss its result, and answer an SOP
 *  thread's question as its addressee. */
import { expect, setDefaultTimeout, test } from "bun:test"
import { register } from "../../../src/features/questions/extension.ts"
import { HarnessError } from "../../../src/runtime/sessions/state.ts"
import type { Office } from "../../../src/server/office.ts"
import type { Hq } from "../../../src/server/hq/core.ts"
import { CEO, addHuman, makeOffice, standInHarness } from "../helpers.ts"
import { question, session } from "../../runtime/store/helpers.ts"
import { PORT, makeHq, signedIn, web } from "./helpers.ts"

// Sign-in commits a person and hashes with git; under a busy machine's load that has taken over 5 s.
setDefaultTimeout(30_000)

type Body = Record<string, unknown>

/** `web` signed in as human `handle`, whom it first commits to the company. */
async function signedInAs(hq: Hq, handle: string) {
  addHuman(hq.office.paths.company, handle)
  const client = await web(hq)
  const [, cookie] = await hq.sessions.issue(handle, { issuedBy: handle, label: null })
  client.cookies.set(`opencorp_hq_${PORT}`, cookie)
  return client
}

/** An SOP thread of minh's whose person is `person`, stored in `office`. */
function thread(office: Office, person: string, over: Parameters<typeof session>[0] = {}) {
  return office.store.createSession(
    session({ kind: "sop", name: "triage r1", sop: { name: "triage", inputs: {} }, opened_by: person, ...over }),
  )
}

test("a session is read by its id behind sign-in, every kind of it", async () => {
  const office = makeOffice()
  const hq = await makeHq(office)
  const sop = thread(office, CEO)
  const chat = office.store.createSession(session({ opened_by: CEO }))
  expect((await (await web(hq)).get(`/api/sessions/${sop.id}`)).status).toBe(401)
  const client = await signedIn(hq)
  for (const s of [sop, chat]) {
    const r = await client.get(`/api/sessions/${s.id}`)
    expect([r.status, (r.json() as Body).id, (r.json() as Body).kind]).toEqual([200, s.id, s.kind])
  }
  const missing = await client.get("/api/sessions/01JA1H0000000000000000000A")
  expect([missing.status, (missing.json() as Body).error]).toEqual([404, "not_found"])
})

test("stop ends an SOP or ask thread for its person or the CEO alone, and no other session", async () => {
  const office = makeOffice()
  const ended: string[] = []
  office.harness = standInHarness({ end: async (id, options) => void ended.push(`${id} ${options?.by}`) })
  const hq = await makeHq(office)
  const head = await office.git.head()
  const sop = thread(office, "ava", { repo_commit: head })
  const ask = office.store.createSession(session({ kind: "ask", opened_by: "ava", question_id: null, repo_commit: head }))
  const chat = office.store.createSession(session({ opened_by: CEO }))
  const ceo = await signedIn(hq)
  const bo = await signedInAs(hq, "bo")
  // Bo is neither the threads' person nor the CEO. A browser sends every write a JSON body.
  for (const s of [sop, ask]) {
    const r = await bo.post(`/api/sessions/${s.id}/end`, {})
    expect([r.status, (r.json() as Body).error]).toEqual([403, "forbidden"])
  }
  const notOne = await ceo.post(`/api/sessions/${chat.id}/end`, {})
  expect([notOne.status, (notOne.json() as Body).error]).toEqual([422, "not_supported"])
  const missing = await ceo.post("/api/sessions/01JA1H0000000000000000000A/end", {})
  expect([missing.status, (missing.json() as Body).error]).toEqual([404, "not_found"])
  expect(ended).toEqual([])
  const ava = await signedInAs(hq, "ava")
  expect((await ava.post(`/api/sessions/${sop.id}/end`, {})).json()).toEqual({ ok: true })
  // The CEO, the employee's approver, stops ava's threads too.
  expect((await ceo.post(`/api/sessions/${ask.id}/end`, {})).json()).toEqual({ ok: true })
  // As who stopped it.
  expect(ended).toEqual([`${sop.id} ava`, `${ask.id} ${CEO}`])
})

test("a stop from another site is refused before anything happens", async () => {
  const office = makeOffice()
  const ended: string[] = []
  office.harness = standInHarness({ end: async (id) => void ended.push(id) })
  const hq = await makeHq(office)
  const sop = thread(office, CEO)
  const client = await signedIn(hq)
  const cross = await client.post(`/api/sessions/${sop.id}/end`, {}, { headers: { "sec-fetch-site": "cross-site" } })
  expect([cross.status, (cross.json() as Body).error]).toEqual([403, "cross_site"])
  const text = await client.request("POST", `/api/sessions/${sop.id}/end`, {
    headers: { "content-type": "text/plain" },
    body: "{}",
  })
  expect([text.status, (text.json() as Body).error]).toEqual([415, "json_required"])
  expect(ended).toEqual([])
})

test("dismiss takes a thread's result away for its people alone", async () => {
  const office = makeOffice()
  const dismissed: [string, string][] = []
  office.harness = standInHarness({
    dismissResult: async (id, { by }) => {
      dismissed.push([id, by])
      return office.store.getSession(id)!
    },
  })
  const hq = await makeHq(office)
  const sop = thread(office, "ava", { status: "ended", result: "Done.", repo_commit: await office.git.head() })
  const refused = await (await signedInAs(hq, "bo")).post(`/api/sessions/${sop.id}/result/dismiss`, {})
  expect([refused.status, (refused.json() as Body).error]).toEqual([403, "forbidden"])
  const ok = await (await signedInAs(hq, "ava")).post(`/api/sessions/${sop.id}/result/dismiss`, {})
  expect([ok.status, (ok.json() as Body).id]).toEqual([200, sop.id])
  expect(dismissed).toEqual([[sop.id, "ava"]])
})

test("an answer goes to an SOP thread's question from its addressee alone, never to a card hq doesn't show whole", async () => {
  const office = makeOffice()
  const answered: [string, unknown, string, string | null][] = []
  office.harness = standInHarness({
    answer: async (id, answer, kind, { by = null } = {}) => {
      answered.push([id, answer, kind, by])
      return office.store.getQuestion(id)!
    },
  })
  const hq = await makeHq(office)
  const sop = thread(office, CEO)
  const chat = office.store.createSession(session({ opened_by: CEO }))
  const asked = office.store.addQuestion(question(sop.id, { addressee: "ava", options: ["Postgres", "SQLite"] }))
  const flowAsk = office.store.addQuestion(question(sop.id, { source: "ask", addressee: "ava", node_id: "pick" }))
  const approval = office.store.addQuestion(question(sop.id, { source: "approval", addressee: "ava" }))
  const codex = office.store.addQuestion(question(sop.id, { source: "harness", addressee: "ava" }))
  const chats = office.store.addQuestion(question(chat.id, { addressee: "ava" }))
  const answer = (client: Awaited<ReturnType<typeof web>>, id: string) =>
    client.post(`/api/questions/${id}/answer`, { answer: "Postgres", answer_kind: "option" })
  const ceo = await signedIn(hq)
  const notTheirs = await answer(ceo, asked.id)
  expect([notTheirs.status, (notTheirs.json() as Body).error]).toEqual([403, "forbidden"])
  const ava = await signedInAs(hq, "ava")
  for (const q of [approval, codex, chats]) {
    const r = await answer(ava, q.id)
    expect([r.status, (r.json() as Body).error, q.source]).toEqual([422, "not_supported", q.source])
  }
  const missing = await answer(ava, "01JA1H0000000000000000000A")
  expect([missing.status, (missing.json() as Body).error]).toEqual([404, "not_found"])
  const bad = await ava.post(`/api/questions/${asked.id}/answer`, { answer: "x", answer_kind: "interrupted" })
  expect([bad.status, (bad.json() as Body).error]).toEqual([422, "invalid_body"])
  expect(answered).toEqual([])
  for (const q of [asked, flowAsk]) expect((await answer(ava, q.id)).status).toBe(200)
  expect(answered).toEqual([
    [asked.id, "Postgres", "option", "ava"],
    [flowAsk.id, "Postgres", "option", "ava"],
  ])
})

test("answer it myself takes an SOP thread's question for the thread's person alone, and no other session's", async () => {
  const office = makeOffice()
  office.harness = standInHarness()
  // The cards, which take a question as the socket's route does.
  register(office)
  const hq = await makeHq(office)
  const sop = thread(office, "ava")
  const chat = office.store.createSession(session({ opened_by: "ava" }))
  const asked = office.store.addQuestion(question(sop.id, { addressee: "kai", asked_to: "@kai" }))
  const chats = office.store.addQuestion(question(chat.id, { addressee: "kai", asked_to: "@kai" }))
  const take = (client: Awaited<ReturnType<typeof web>>, id: string) => client.post(`/api/questions/${id}/take`, {})
  const refused = await take(await signedIn(hq), asked.id)
  expect([refused.status, (refused.json() as Body).error]).toEqual([403, "forbidden"])
  expect(office.store.getQuestion(asked.id)!.addressee).toBe("kai")
  const ava = await signedInAs(hq, "ava")
  const notOne = await take(ava, chats.id)
  expect([notOne.status, (notOne.json() as Body).error]).toEqual([422, "not_supported"])
  const missing = await take(ava, "01JA1H0000000000000000000A")
  expect([missing.status, (missing.json() as Body).error]).toEqual([404, "not_found"])
  const ok = await take(ava, asked.id)
  expect(ok.status).toBe(200)
  expect(ok.json()).toMatchObject({ id: asked.id, addressee: "ava", addressee_session: null, fallback_note: "@ava took the question" })
})

test("an SOP thread's inboxes are read behind sign-in, and what goes to them goes to SOP threads alone", async () => {
  const office = makeOffice()
  const sent: unknown[][] = []
  const inboxes = { message: "messages", inboxes: [{ name: "messages", takes: "text" as const, items: null }] }
  office.harness = standInHarness({
    inboxes: async (id) => (sent.push(["inboxes", id]), inboxes),
    prompt: async (id, text, options) => (sent.push(["prompt", id, text, options?.by, options?.inbox]), "turn"),
    sendValue: async (id, inbox, value, options) => (sent.push(["value", id, inbox, value, options?.by]), "turn"),
  })
  const hq = await makeHq(office)
  const sop = thread(office, "ava")
  const chat = office.store.createSession(session({ opened_by: CEO }))
  expect((await (await web(hq)).get(`/api/sessions/${sop.id}/inboxes`)).status).toBe(401)
  const bo = await signedInAs(hq, "bo")
  expect((await bo.get(`/api/sessions/${sop.id}/inboxes`)).json()).toEqual(inboxes)
  // Text from any signed-in person, a value to the inbox it names; the harness holds a value to the thread's person.
  expect((await bo.post(`/api/sessions/${sop.id}/prompt`, { text: "Look at the tests." })).json()).toEqual({ ok: true })
  const verdict = { approve: true, note: "fine" }
  expect((await bo.post(`/api/sessions/${sop.id}/prompt`, { inbox: "verdicts", value: verdict })).status).toBe(200)
  const toChat = await bo.post(`/api/sessions/${chat.id}/prompt`, { text: "hi" })
  expect([toChat.status, (toChat.json() as Body).error]).toEqual([422, "not_supported"])
  const missing = await bo.post("/api/sessions/01JA1H0000000000000000000A/prompt", { text: "hi" })
  expect([missing.status, (missing.json() as Body).error]).toEqual([404, "not_found"])
  expect(sent).toEqual([
    ["inboxes", sop.id],
    ["prompt", sop.id, "Look at the tests.", "bo", null],
    ["value", sop.id, "verdicts", verdict, "bo"],
  ])
})

test("hq reads an employee's SOP forms and starts one from its form, as the signed-in person, in the folder and mode given", async () => {
  const office = makeOffice()
  const asked: unknown[] = []
  const form = { name: "triage", description: null, inputs: { properties: {}, type: "object" } }
  // As the office: only ava, minh's manager, may.
  const refused = () => new HarnessError(403, "not_allowed", "only the CEO or someone @minh reports to, directly or up the chain, may start @minh's SOPs")
  office.harness = standInHarness({
    sopForms: async (starter) => {
      asked.push(["forms", starter])
      if ("by" in starter && starter.by !== "ava") throw refused()
      return [form]
    },
    startSop: async (sop, inputs, starter) => {
      asked.push(["start", sop, inputs, starter])
      if ("by" in starter && starter.by !== "ava") throw refused()
      return thread(office, "ava")
    },
  })
  const hq = await makeHq(office)
  expect((await (await web(hq)).get("/api/people/minh/sops")).status).toBe(401)
  // A start from no one signed in, as an employee's shell that reached HQ would make: refused before the office hears
  // of it, its message never given as a person's.
  const said = { role: "user", parts: [{ type: "text", text: "ship it" }] }
  const nobody = await (await web(hq)).post("/api/people/minh/sops", { sop: "triage", inputs: { said }, cwd: "/w/app" })
  expect([nobody.status, (nobody.json() as Body).error]).toEqual([401, "sign_in_required"])
  const ava = await signedInAs(hq, "ava")
  expect((await ava.get("/api/people/minh/sops")).json()).toEqual([form])
  const bad = await ava.post("/api/people/minh/sops", { sop: "triage", inputs: {} })
  expect([bad.status, (bad.json() as Body).error]).toEqual([422, "invalid_body"])
  const badMode = await ava.post("/api/people/minh/sops", { sop: "triage", inputs: {}, cwd: "/w/app", mode: "yolo" })
  expect([badMode.status, (badMode.json() as Body).error]).toEqual([422, "invalid_body"])
  const r = await ava.post("/api/people/minh/sops", { sop: "triage", inputs: { change: "PR 1" }, cwd: "/w/app" })
  expect([r.status, (r.json() as Body).kind]).toEqual([200, "sop"])
  const strict = await ava.post("/api/people/minh/sops", { sop: "triage", inputs: {}, cwd: "/w/app", mode: "default" })
  expect(strict.status).toBe(200)
  const bo = await signedInAs(hq, "bo")
  for (const reply of [await bo.get("/api/people/minh/sops"), await bo.post("/api/people/minh/sops", { sop: "triage", cwd: "/w" })]) {
    expect([reply.status, (reply.json() as Body).error, (reply.json() as Body).message]).toEqual([
      403,
      "not_allowed",
      "only the CEO or someone @minh reports to, directly or up the chain, may start @minh's SOPs",
    ])
  }
  expect(asked).toEqual([
    ["forms", { by: "ava", handle: "minh" }],
    ["start", "triage", { change: "PR 1" }, { by: "ava", handle: "minh", cwd: "/w/app", mode: "auto" }],
    ["start", "triage", {}, { by: "ava", handle: "minh", cwd: "/w/app", mode: "default" }],
    ["forms", { by: "bo", handle: "minh" }],
    ["start", "triage", {}, { by: "bo", handle: "minh", cwd: "/w", mode: "auto" }],
  ])
})
