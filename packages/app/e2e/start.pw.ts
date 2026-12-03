import { expect, test, type APIRequestContext, type Page } from "@playwright/test"
import type { SopForm } from "@opencorp/protocol"
import { acme } from "./company"

/** @minh's SOPs: triage, whose form takes a task, an issue number and a size; release, which takes nothing. */
const SOPS: SopForm[] = [
  {
    name: "triage",
    description: "Find why a test fails and fix it.",
    inputs: {
      additionalProperties: false,
      properties: {
        task: { description: "What to fix.", title: "Task", type: "string" },
        issue: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, title: "Issue" },
        size: { enum: ["small", "large"], title: "Size", type: "string" },
      },
      required: ["task", "size"],
      type: "object",
    },
  },
  { name: "release", description: "Ship what's on main.", inputs: { additionalProperties: false, properties: {}, type: "object" } },
]

/** Acme, with @minh and @lead listing SOPs in their person.yaml; HQ can start @minh's. */
async function seed(request: APIRequestContext) {
  const listed = { minh: ["triage", "release"], lead: ["report"] } as Record<string, string[]>
  const people = acme().view.people.map((p) =>
    listed[p.handle] ? { ...p, sops: listed[p.handle]!.map((name) => ({ flow: `${name}.yaml`, name })) } : p,
  )
  await request.post("/__fixture/set", { data: { signedIn: true, view: { people }, sops: { minh: SOPS } } })
}

test.beforeEach(async ({ request }) => {
  await request.post("/__fixture/reset")
  await seed(request)
})

const panel = (page: Page, name: string) => page.getByRole("complementary", { name })
const form = (page: Page) => page.getByRole("form", { name: "Start an SOP" })
const writes = async (request: APIRequestContext) =>
  (await (await request.get("/__fixture/log")).json()).writes.map((w: { path: string; body: unknown }) => [w.path, w.body])

/** Opens `name`'s panel from the Org list. */
async function openPanel(page: Page, name: string) {
  await page.goto("/")
  if (page.viewportSize()!.width >= 768) await page.getByRole("radio", { name: "List" }).click()
  await page.getByRole("treeitem", { name: new RegExp(name) }).click()
}

test("an employee's panel starts one of their SOPs: pick it, its folder prefilled, fill its form, and its thread opens", async ({ page, request }) => {
  await openPanel(page, "Minh")
  await panel(page, "Minh").getByRole("button", { name: "Start an SOP" }).click()
  const sops = form(page).getByRole("radiogroup", { name: "SOP" })
  await expect(sops.getByRole("radio")).toHaveCount(2)
  await expect(sops.getByRole("radio", { name: "triage" })).toBeChecked()
  await expect(sops.getByRole("radio", { name: "triage" })).toHaveAccessibleDescription("Find why a test fails and fix it.")
  // Where @minh's newest session works.
  await expect(form(page).getByLabel("Folder")).toHaveValue("/work")
  await expect(form(page).getByLabel("Task")).toHaveAccessibleDescription("What to fix.")
  await form(page).getByLabel("Issue (optional)").fill("twelve")
  await form(page).getByRole("button", { name: "Start" }).click()
  await expect(form(page).getByLabel("Task")).toHaveAccessibleDescription("What to fix. Required")
  await expect(form(page).getByLabel("Issue (optional)")).toHaveAccessibleDescription("Must be a whole number")
  await expect(form(page).getByLabel("Size")).toHaveAccessibleDescription("Required")
  expect(await writes(request)).toEqual([])
  await form(page).getByLabel("Task").fill("Fix the flaky test.")
  await form(page).getByLabel("Issue (optional)").fill("12")
  await form(page).getByLabel("Size").selectOption("large")
  await form(page).getByRole("button", { name: "Start" }).click()
  await expect(page).toHaveURL(/\/threads\/T-triage-r1$/)
  const thread = page.getByRole("region", { name: "Thread" })
  await expect(thread.getByRole("heading", { name: "triage r1" })).toBeVisible()
  await expect(thread.getByTestId("thread-status")).toHaveText("queued")
  await expect(thread.getByRole("region", { name: "Inputs" }).getByRole("term")).toHaveText(["task", "issue", "size"])
  expect(await writes(request)).toEqual([
    ["/api/people/minh/sops", { sop: "triage", inputs: { task: "Fix the flaky test.", issue: 12, size: "large" }, cwd: "/work" }],
  ])
})

test("a start the office refuses shows why and keeps the form; a folder must be given", async ({ page, request }) => {
  await openPanel(page, "Minh")
  await panel(page, "Minh").getByRole("button", { name: "Start an SOP" }).click()
  await form(page).getByRole("radio", { name: "release" }).check()
  await expect(form(page).getByRole("textbox")).toHaveCount(1)
  await form(page).getByLabel("Folder").fill("")
  await form(page).getByRole("button", { name: "Start" }).click()
  await expect(form(page).getByLabel("Folder")).toHaveAccessibleDescription("Required")
  await form(page).getByLabel("Folder").fill("/")
  await form(page).getByRole("button", { name: "Start" }).click()
  await expect(form(page).getByRole("alert")).toHaveText(
    "Couldn't start it: cwd can't be a workspace: it is the root (the office log has the paths).")
  await expect(form(page).getByLabel("Folder")).toHaveValue("/")
  await expect(form(page).getByRole("radio", { name: "release" })).toBeChecked()
  await form(page).getByLabel("Folder").fill("/work/acme")
  await form(page).getByRole("button", { name: "Start" }).click()
  await expect(page).toHaveURL(/\/threads\/T-release-r1$/)
  expect(await writes(request)).toEqual([
    ["/api/people/minh/sops", { sop: "release", inputs: {}, cwd: "/" }],
    ["/api/people/minh/sops", { sop: "release", inputs: {}, cwd: "/work/acme" }],
  ])
})

test("only an agent who lists SOPs has Start an SOP; one HQ can start none of says so; Cancel closes it", async ({ page }) => {
  await openPanel(page, "Kai")
  await expect(panel(page, "Kai").getByRole("button", { name: "Start an SOP" })).toHaveCount(0)
  await openPanel(page, "Ann")
  await expect(panel(page, "Ann").getByRole("button", { name: "Start an SOP" })).toHaveCount(0)
  await openPanel(page, "Lead")
  await panel(page, "Lead").getByRole("button", { name: "Start an SOP" }).click()
  await expect(form(page)).toContainText("None of @lead's SOPs can start now: the company's lint says why.")
  await form(page).getByRole("button", { name: "Cancel" }).click()
  await expect(form(page)).toHaveCount(0)
  await expect(panel(page, "Lead").getByRole("button", { name: "Start an SOP" })).toBeVisible()
})
