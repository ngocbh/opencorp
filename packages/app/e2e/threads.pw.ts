import { expect, test, type APIRequestContext, type Page } from "@playwright/test"
import type { Question, Session } from "@opencorp/protocol"
import { acme, card, session, T } from "./company"
import { reconnect } from "./reconnect"
import { node, rid, run } from "./runs"

const NOTE =
  "Connection 'work' changed since this thread's run started: its endpoint, model, settings, header names, env or " +
  "sign-in. A run can't move to another connection, so this thread waits until it is back as it was; Stop ends it."

/** An SOP thread of @minh's for the CEO, its SOP and inputs given. */
const sop = (id: string, status: Session["status"], name: string, over: Partial<Session> = {}) =>
  session(id, "minh", status, { kind: "sop", name, sop: { name: name.split(" ")[0]!, inputs: {} }, opened_by: "ngocbh", ...over })

/** @minh's chat (run 70), which started the triage SOP thread (run 72) and asked @kai, who answers in an ask thread
 *  (run 71); a release thread that ran on its own (run 73) and ended. */
function threads(): { sessions: Session[]; questions: Question[] } {
  const from = { session_id: "S-chat", run_id: rid(70), node_id: "chat#1/reply", trusted: true }
  return {
    sessions: [
      ...acme().sessions,
      sop("T-triage", "waiting", "triage r1", {
        sop: { name: "triage", inputs: { task: "Fix the flaky test.", issue: 12 } },
        waiting_on: ["ngocbh"], started_from: from, run_ids: [rid(72)],
      }),
      sop("T-queued", "queued", "triage r2"),
      sop("T-paused", "waiting", "deploy r1", { waiting_on: ["ngocbh"], model_note: NOTE, run_ids: [rid(74)] }),
      // Its run finished: its output only reads like a stop.
      sop("T-done", "ended", "release r1", { result: "Stopped: nginx on web-3.\nStarted: nginx on web-4.", run_ids: [rid(73)] }),
      // Stopped before its run started.
      sop("T-early", "ended", "triage r0", { result: "Stopped before it finished." }),
      sop("T-gone", "ended", "release r0", { result: "Released v1.1.", result_dismissed_at: T }),
      session("T-ask", "kai", "busy", { kind: "ask", question_id: "Q-ask", opened_by: "ngocbh", run_ids: [rid(71)] }),
    ],
    questions: [
      ...acme().questions,
      card("Q-pick", "T-triage", "minh", { run_id: rid(72), question: "Which database?", options: ["Postgres", "SQLite"] }),
      card("Q-ask", "S-chat", "minh", { run_id: rid(70), question: "Is the flaky test known?", addressee: "kai",
                                        addressee_session: "T-ask", asked_to: "@kai" }),
    ],
  }
}

/** The fixture with the threads, their runs (the chat's two nested under it) and the triage run's page. */
async function seed(request: APIRequestContext, over: Record<string, unknown> = {}) {
  const chat = run(70, { person: "minh", participants: ["minh"], status: "idle", ended_at: null, session_id: "S-chat" })
  const triage = run(72, { flow: "sop", flow_path: "people/minh/triage.yaml", person: "minh", parent_run_id: rid(70),
                           session_id: "T-triage", status: "waiting", ended_at: null, current_nodes: ["pick"] })
  const ask = run(71, { flow: "ask", flow_path: "shared/flows/ask.yaml", person: "kai", parent_run_id: rid(70),
                        session_id: "T-ask", status: "running", ended_at: null })
  const release = run(73, { flow: "sop", flow_path: "people/minh/release.yaml", person: "minh", session_id: "T-done" })
  const runs = { runs: [release, { ...chat, children_total: 2 }], children: { [rid(70)]: [triage, ask] } }
  await request.post("/__fixture/set", { data: { signedIn: true, runs, ...threads(), ...over } })
  await request.post("/__fixture/run", { data: { id: rid(72), add: [node(3, "pick", { status: "open", end_seq: null })] } })
  await request.post("/__fixture/run", { data: { id: rid(73), add: [node(1, "release")] } })
}

test.beforeEach(async ({ request }) => {
  await request.post("/__fixture/reset")
  await seed(request)
})

const panel = (page: Page, name: string) => page.getByRole("complementary", { name })
const listed = (page: Page, name: string) => panel(page, name).getByRole("list", { name: "Threads" }).getByRole("listitem")
const thread = (page: Page) => page.getByRole("region", { name: "Thread" })
const status = (page: Page) => thread(page).getByTestId("thread-status")
const result = (page: Page) => thread(page).getByRole("region", { name: "Result" }).locator("pre")
const writes = async (request: APIRequestContext) => (await (await request.get("/__fixture/log")).json()).writes

/** Opens `name`'s panel from the Org list. */
async function openPanel(page: Page, name: string) {
  await page.goto("/")
  if (page.viewportSize()!.width >= 768) await page.getByRole("radio", { name: "List" }).click()
  await page.getByRole("treeitem", { name: new RegExp(name) }).click()
}

test("a person's panel lists their threads and how each stands; a dismissed result and their chats aren't there", async ({ page }) => {
  await openPanel(page, "Minh")
  await expect(listed(page, "Minh")).toHaveText([
    "triage r1 · waiting on you",
    "triage r2 · queued",
    `deploy r1 · waiting on youPaused: ${NOTE}`,
    "triage r0 · stopped",
    "release r1 · done",
  ])
  await expect(panel(page, "Minh").getByRole("list", { name: "Active sessions" }).getByRole("listitem")).toHaveCount(1)
  await openPanel(page, "Kai")
  await expect(listed(page, "Kai")).toHaveText(["ask thread · running"])
  await listed(page, "Kai").getByRole("link", { name: "ask thread" }).click()
  await expect(page).toHaveURL(/\/threads\/T-ask$/)
})

test("a thread's page: how it stands, its SOP, where it started, its inputs, and its run", async ({ page }) => {
  await openPanel(page, "Minh")
  await listed(page, "Minh").getByRole("link", { name: "triage r1" }).click()
  await expect(page).toHaveURL(/\/threads\/T-triage$/)
  await expect(thread(page).getByRole("heading", { name: "triage r1" })).toBeVisible()
  await expect(thread(page)).toContainText("@minh · SOP thread · for @ngocbh")
  await expect(status(page)).toHaveText("waiting on you")
  await expect(thread(page).getByRole("link", { name: rid(70).slice(-8) })).toHaveAttribute("href", `/runs/${rid(70)}`)
  const inputs = thread(page).getByRole("region", { name: "Inputs" })
  await expect(inputs.getByRole("term")).toHaveText(["task", "issue"])
  await expect(inputs.getByRole("definition")).toHaveText(["Fix the flaky test.", "12"])
  // Its run, as Run Logs shows it, with no link back to this page.
  const header = page.getByRole("region", { name: "Run" })
  await expect(header.getByRole("heading", { name: "sop", exact: true })).toBeVisible()
  await expect(header).toContainText("SOP thread")
  await expect(header.getByRole("link", { name: /SOP thread/ })).toHaveCount(0)
  await expect(page.getByRole("tree", { name: "Overview" }).getByRole("treeitem")).toHaveText([/pick/])
})

test("its addressee answers a thread's question on its page; the card goes once it is answered", async ({ page, request }) => {
  await page.goto("/threads/T-triage")
  const question = thread(page).getByRole("group", { name: "Question" })
  await expect(question).toContainText("Which database?")
  await question.getByRole("button", { name: "SQLite" }).click()
  await expect(question).toHaveCount(0)
  await page.goto("/threads/T-paused")
  // A typed answer, on a card that offers no options.
  await request.post("/__fixture/set", { data: { questions: [
    ...threads().questions, card("Q-why", "T-paused", "minh", { question: "Why deploy now?" }),
  ] } })
  await page.reload()
  const typed = thread(page).getByRole("group", { name: "Question" })
  await typed.getByLabel("Your answer").fill("  The fix is in.  ")
  await typed.getByRole("button", { name: "Send" }).click()
  await expect(typed).toHaveCount(0)
  expect((await writes(request)).map((w: { path: string; body: unknown }) => [w.path, w.body])).toEqual([
    ["/api/questions/Q-pick/answer", { answer: "SQLite", answer_kind: "option" }],
    ["/api/questions/Q-why/answer", { answer: "The fix is in.", answer_kind: "text" }],
  ])
})

test("a half-typed answer, its focus and a refusal stay as HQ re-reads its questions or one changes", async ({ page, request }) => {
  const why = card("Q-why", "T-paused", "minh", { title: "Why", question: "Why deploy now?" })
  const where = card("Q-where", "T-paused", "minh", { title: "Where", question: "Deploy where?", created_at: "2026-10-20T10:00:00.000Z" })
  await request.post("/__fixture/set", { data: { questions: [why, where], fail: { "/api/questions/Q-why/answer": {
    status: 409, error: "not_open", message: "the chat continues on a fresh run" } } } })
  await page.goto("/threads/T-paused")
  const questions = thread(page).getByRole("region", { name: "Questions" }).getByRole("group", { name: /^Wh/ })
  const answer = thread(page).getByRole("group", { name: "Why" })
  const box = answer.getByLabel("Your answer")
  await box.fill("The fix")
  await box.press("Enter")
  const refusal = answer.getByRole("alert")
  await expect(refusal).toHaveText("Couldn't answer: the chat continues on a fresh run.")
  await reconnect(page, request)
  await expect(box).toHaveValue("The fix")
  await expect(box).toBeFocused()
  await expect(refusal).toBeVisible()
  // Its own change shows on the card, which keeps the rest.
  const changed = { ...why, fallback_note: "@kai is away.", updated_at: "2026-10-20T10:00:00.000Z" }
  await request.post("/__fixture/emit", { data: { event: { type: "question.updated", data: changed } } })
  await expect(answer).toContainText("@kai is away.")
  await expect(box).toHaveValue("The fix")
  await expect(box).toBeFocused()
  await expect(questions.getByRole("heading")).toHaveText(["Why", "Where"])
  await request.post("/__fixture/set", { data: { fail: {} } })
  await page.keyboard.type(" is in.")
  await page.keyboard.press("Enter")
  await expect(answer).toHaveCount(0)
  await expect(questions.getByRole("heading")).toHaveText(["Where"])
  expect((await writes(request)).at(-1).body).toEqual({ answer: "The fix is in.", answer_kind: "text" })
})

test("an option that has the focus keeps it as HQ re-reads its questions, so Enter still answers", async ({ page, request }) => {
  await page.goto("/threads/T-triage")
  const question = thread(page).getByRole("group", { name: "Question" })
  await question.getByRole("button", { name: "SQLite" }).focus()
  await reconnect(page, request)
  await page.keyboard.press("Enter")
  await expect(question).toHaveCount(0)
  expect((await writes(request)).map((w: { body: unknown }) => w.body)).toEqual([{ answer: "SQLite", answer_kind: "option" }])
})

test("a typed secret goes with its question: one that takes its place starts empty", async ({ page, request }) => {
  const token = (id: string) =>
    card(id, "T-paused", "minh", { questions: [{ question: "Paste the token", header: "Token", options: [], secret: true }] })
  await request.post("/__fixture/set", { data: { questions: [token("Q-one")] } })
  await page.goto("/threads/T-paused")
  const box = thread(page).getByRole("group", { name: "Token" }).getByLabel("Your answer")
  await expect(box).toHaveAttribute("type", "password")
  await box.fill("hunter2")
  await reconnect(page, request)
  await expect(box).toHaveValue("hunter2")
  // Closed while HQ was away, with another like it asked since: both are in the one re-read.
  await request.post("/__fixture/set", { data: { questions: [token("Q-two")] } })
  await reconnect(page, request)
  await expect(box).toHaveValue("")
  await request.post("/__fixture/emit", { data: { event: { type: "question.updated",
    data: { ...token("Q-two"), status: "stale", updated_at: "2026-10-20T10:00:00.000Z" } } } })
  await expect(box).toHaveCount(0)
})

test("anyone else sees who a question waits on, and neither Stop nor Dismiss", async ({ page, request }) => {
  await request.post("/__fixture/set", { data: { whoami: { person: "ann", device: "web-abc123" } } })
  await page.goto("/threads/T-triage")
  await expect(status(page)).toHaveText("waiting on @ngocbh")
  const question = thread(page).getByRole("group", { name: "Question" })
  await expect(question).toContainText("Waiting on @ngocbh.")
  await expect(question.getByRole("button")).toHaveCount(0)
  await expect(thread(page).getByRole("button", { name: "Stop" })).toHaveCount(0)
  await page.goto("/threads/T-done")
  await expect(status(page)).toHaveText("done")
  await expect(result(page)).toHaveText("Stopped: nginx on web-3.\nStarted: nginx on web-4.")
  await expect(thread(page).getByRole("button", { name: "Dismiss" })).toHaveCount(0)
})

test("the thread's person takes a question waiting on an employee, then answers it; nobody else may", async ({ page, request }) => {
  const toKai = card("Q-kai2", "T-triage", "minh", { run_id: rid(72), question: "Which branch?", options: ["main", "dev"],
                                                    addressee: "kai", addressee_session: "T-ask", asked_to: "@kai" })
  await request.post("/__fixture/set", { data: { questions: [toKai] } })
  await page.goto("/threads/T-triage")
  const question = thread(page).getByRole("group", { name: "Question" })
  await expect(question).toContainText("Waiting on @kai.")
  await question.getByRole("button", { name: "Answer it myself" }).click()
  await expect(question).toContainText("@ngocbh took the question")
  await question.getByRole("button", { name: "dev" }).click()
  await expect(question).toHaveCount(0)
  expect((await writes(request)).map((w: { path: string }) => w.path)).toEqual([
    "/api/questions/Q-kai2/take",
    "/api/questions/Q-kai2/answer",
  ])
  await request.post("/__fixture/set", { data: { questions: [toKai], whoami: { person: "ann", device: "web-abc123" } } })
  await page.reload()
  await expect(question).toContainText("Waiting on @kai.")
  await expect(question.getByRole("button")).toHaveCount(0)
})

test("an approval card is answered in the TUI, which shows the whole call", async ({ page, request }) => {
  await request.post("/__fixture/set", { data: { questions: [
    card("Q-run", "T-triage", "minh", { source: "approval", title: "Run a command?", question: "rm -rf build", options: ["Yes", "No"] }),
  ] } })
  await page.goto("/threads/T-triage")
  const approval = thread(page).getByRole("group", { name: "Run a command?" })
  await expect(approval).toContainText("rm -rf build")
  await expect(approval).toContainText("Answer it in the TUI, which shows the whole card.")
  await expect(approval.getByRole("button")).toHaveCount(0)
})

test("Stop asks once more, then stops the thread; its result shows, and Dismiss takes it out of the list", async ({ page, request }) => {
  await page.goto("/threads/T-triage")
  await thread(page).getByRole("button", { name: "Stop" }).click()
  const confirm = thread(page).getByRole("group", { name: "Stop this thread?" })
  await confirm.getByRole("button", { name: "Cancel" }).click()
  await expect(status(page)).toHaveText("waiting on you")
  await thread(page).getByRole("button", { name: "Stop" }).click()
  await confirm.getByRole("button", { name: "Stop thread" }).click()
  await expect(status(page)).toHaveText("stopped by you")
  await expect(result(page)).toHaveText("Stopped before it finished.")
  await expect(thread(page).getByRole("button", { name: "Stop" })).toHaveCount(0)
  await thread(page).getByRole("button", { name: "Dismiss" }).click()
  await expect(thread(page)).toContainText("Dismissed by you: it no longer shows in its employee's list.")
  expect((await writes(request)).map((w: { path: string }) => w.path)).toEqual([
    "/api/sessions/T-triage/end",
    "/api/sessions/T-triage/result/dismiss",
  ])
  await openPanel(page, "Minh")
  await expect(listed(page, "Minh")).toHaveText(["triage r2 · queued", /^deploy r1/, "triage r0 · stopped", "release r1 · done"])
})

test("the CEO stops a thread whose person is someone else, and its page says who stopped it", async ({ page, request }) => {
  await request.post("/__fixture/set", { data: { sessions: [...threads().sessions, sop("T-ann", "busy", "triage r3", { opened_by: "ann" })] } })
  await page.goto("/threads/T-ann")
  await thread(page).getByRole("button", { name: "Stop" }).click()
  await thread(page).getByRole("group", { name: "Stop this thread?" }).getByRole("button", { name: "Stop thread" }).click()
  await expect(status(page)).toHaveText("stopped by you")
  expect((await writes(request)).map((w: { path: string }) => w.path)).toEqual(["/api/sessions/T-ann/end"])
  // Its person reads who stopped it, and sees no Stop on the stopped thread.
  await request.post("/__fixture/set", { data: { whoami: { person: "ann", device: "web-abc123" } } })
  await page.reload()
  await expect(status(page)).toHaveText("stopped by @ngocbh")
  await expect(thread(page).getByRole("button", { name: "Stop" })).toHaveCount(0)
})

test("a thread's page says who last pressed Esc on it and who dismissed its result; a person's chats who pressed Esc", async ({ page, request }) => {
  const sessions = threads().sessions.map((x) =>
    x.id === "T-done"
      ? { ...x, interrupted_by: "ann", interrupted_at: T, result_dismissed_at: T, result_dismissed_by: "ann" }
      : x.id === "S-minh"
        ? { ...x, interrupted_by: "ann", interrupted_at: T }
        : x,
  )
  await request.post("/__fixture/set", { data: { sessions } })
  await page.goto("/threads/T-done")
  await expect(thread(page)).toContainText("Last Esc by @ann.")
  await expect(thread(page)).toContainText("Dismissed by @ann: it no longer shows in its employee's list.")
  await openPanel(page, "Minh")
  await expect(panel(page, "Minh").getByRole("list", { name: "Active sessions" }).getByRole("listitem")).toContainText(
    "last Esc by @ann",
  )
})

test("an ask thread's page names the question it answers; a queued thread's says its run waits for a slot", async ({ page }) => {
  await page.goto("/threads/T-ask")
  await expect(thread(page).getByRole("heading", { name: "ask thread" })).toBeVisible()
  await expect(thread(page)).toContainText("Is the flaky test known?")
  await expect(thread(page).getByRole("region", { name: "Inputs" })).toHaveCount(0)
  await page.goto("/threads/T-queued")
  await expect(status(page)).toHaveText("queued")
  await expect(page.getByText("Its run starts once one of its employee's slots is free.")).toBeVisible()
  await page.goto("/threads/T-paused")
  await expect(thread(page)).toContainText(`Paused: ${NOTE}`)
})

test("a thread that isn't there says so", async ({ page }) => {
  await page.goto("/threads/NOPE")
  await expect(page.getByRole("alert")).toHaveText("There's no thread NOPE.")
})

test("Run Logs nests a chat's SOP and ask threads under it, each linking to its thread's page", async ({ page }) => {
  await page.goto("/runs")
  const table = page.getByRole("table", { name: "Runs" })
  await table.getByRole("button", { name: `2 runs under ${rid(70).slice(-8)}` }).click()
  const nested = table.locator('tr[aria-level="2"]')
  await expect(nested).toHaveCount(2)
  await expect(nested.nth(0)).toContainText("sop")
  await expect(nested.nth(1)).toContainText("ask")
  await expect(nested.nth(1).getByRole("link", { name: "ask thread" })).toHaveAttribute("href", "/threads/T-ask")
  await nested.nth(0).getByRole("link", { name: "SOP thread" }).click()
  await expect(page).toHaveURL(/\/threads\/T-triage$/)
  await expect(status(page)).toHaveText("waiting on you")
})

/** The triage thread's inboxes: its message inbox, another text inbox, and a typed one of verdicts. */
const INBOXES = {
  message: "messages",
  inboxes: [
    { name: "messages", takes: "text", items: null },
    { name: "feedback", takes: "text", items: null },
    {
      name: "verdicts",
      takes: "value",
      items: {
        additionalProperties: false,
        properties: { approve: { title: "Approve", type: "boolean" }, note: { title: "Note", type: "string" } },
        required: ["approve"],
        title: "verdict",
        type: "object",
      },
    },
  ],
}

const sends = async (request: APIRequestContext) =>
  (await writes(request)).map((w: { path: string; body: unknown }) => [w.path, w.body])

test("anyone signed in sends text to a live thread's text inboxes; a refusal shows and keeps the text", async ({ page, request }) => {
  await request.post("/__fixture/set", { data: { whoami: { person: "ann", device: "web-abc123" },
                                                  inboxes: { "T-triage": INBOXES, "T-queued": INBOXES } } })
  await page.goto("/threads/T-triage")
  const message = thread(page).getByRole("group", { name: "Message" })
  await message.getByLabel("Message to @minh").fill("Try the cache first.")
  await message.getByRole("button", { name: "Send" }).click()
  await expect(message.getByRole("status")).toHaveText("Sent.")
  await expect(message.getByLabel("Message to @minh")).toHaveValue("")
  const feedback = thread(page).getByRole("group", { name: "feedback" })
  await feedback.getByLabel("Text for feedback").fill("Shorter, please.")
  await feedback.getByRole("button", { name: "Send" }).click()
  await expect(feedback.getByRole("status")).toHaveText("Sent.")
  // Its typed inbox is its person's alone.
  await expect(thread(page).getByRole("group", { name: "verdicts" })).toHaveCount(0)
  expect(await sends(request)).toEqual([
    ["/api/sessions/T-triage/prompt", { text: "Try the cache first." }],
    ["/api/sessions/T-triage/prompt", { text: "Shorter, please.", inbox: "feedback" }],
  ])
  // A queued thread takes nothing yet: the office says so, and the text stays to send later.
  await page.goto("/threads/T-queued")
  const queued = thread(page).getByRole("group", { name: "Message" })
  await queued.getByLabel("Message to @minh").fill("Start with the logs.")
  await queued.getByRole("button", { name: "Send" }).click()
  await expect(queued.getByRole("alert")).toHaveText(
    "Couldn't send it: this thread hasn't started yet: its start is queued; try again once it runs.")
  await expect(queued.getByLabel("Message to @minh")).toHaveValue("Start with the logs.")
})

test("the thread's person fills a typed inbox: what doesn't fit is named and nothing is sent; a refusal keeps the form", async ({ page, request }) => {
  await request.post("/__fixture/set", { data: { inboxes: { "T-triage": INBOXES } } })
  await page.goto("/threads/T-triage")
  const verdicts = thread(page).getByRole("group", { name: "verdicts" })
  await verdicts.getByLabel("Note (optional)").fill("Ship it.")
  await verdicts.getByRole("button", { name: "Send" }).click()
  await expect(verdicts.getByLabel("Approve")).toHaveAccessibleDescription("Required")
  expect(await writes(request)).toEqual([])
  await verdicts.getByLabel("Approve").selectOption("Yes")
  await verdicts.getByRole("button", { name: "Send" }).click()
  await expect(verdicts.getByRole("status")).toHaveText("Sent.")
  await expect(verdicts.getByLabel("Note (optional)")).toHaveValue("")
  expect(await sends(request)).toEqual([
    ["/api/sessions/T-triage/prompt", { inbox: "verdicts", value: { approve: true, note: "Ship it." } }],
  ])
  await request.post("/__fixture/set", { data: { fail: { "/api/sessions/T-triage/prompt": {
    status: 422, error: "refused", message: "the value doesn't fit the inbox's type" } } } })
  await verdicts.getByLabel("Approve").selectOption("No")
  await verdicts.getByRole("button", { name: "Send" }).click()
  await expect(verdicts.getByRole("alert")).toHaveText("Couldn't send it: the value doesn't fit the inbox's type.")
  await expect(verdicts.getByLabel("Approve")).toHaveValue("false")
})

test("a thread shows its inboxes only while it is live; a failed read says so and is tried again", async ({ page, request }) => {
  await request.post("/__fixture/set", { data: { inboxes: { "T-triage": INBOXES, "T-done": INBOXES },
                                                  fail: { "/api/sessions/T-triage/inboxes": 500 } } })
  await page.goto("/threads/T-done")
  await expect(result(page)).toBeVisible()
  await expect(thread(page).getByRole("region", { name: "Inboxes" })).toHaveCount(0)
  await page.goto("/threads/T-triage")
  const inboxes = thread(page).getByRole("region", { name: "Inboxes" })
  await expect(inboxes.getByRole("alert")).toHaveText("Couldn't read its inboxes: /api/sessions/T-triage/inboxes failed.")
  await request.post("/__fixture/set", { data: { fail: {} } })
  await inboxes.getByRole("button", { name: "Retry" }).click()
  await expect(inboxes.getByRole("group")).toHaveCount(3)
  // Stopped, it takes nothing more.
  await thread(page).getByRole("button", { name: "Stop" }).click()
  await thread(page).getByRole("group", { name: "Stop this thread?" }).getByRole("button", { name: "Stop thread" }).click()
  await expect(status(page)).toHaveText("stopped by you")
  await expect(inboxes).toHaveCount(0)
})
