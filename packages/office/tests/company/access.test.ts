/** Who may change a profile, hire under a manager, or oversee an employee (start its SOPs, save its rules), and the
 *  commit line naming them. */
import { expect, setDefaultTimeout, test } from "bun:test"
import { actorLine, mayEditProfile, mayHireUnder, mayStartSops, oversees, sopStarters } from "../../src/company/access.ts"
import { loadRepo } from "../../src/company/loader.ts"
import { makeCompany, person } from "./helpers.ts"

setDefaultTimeout(30_000)

/** A person file for `handle` of `kind` reporting to `manager`. */
function someone(handle: string, manager: string | null, kind = "human"): Record<string, unknown> {
  const extra = kind === "agent" ? { main: "../../shared/flows/chat.yaml", tools: ["yian"] } : {}
  return { handle, name: handle, kind, title: "R", manager, ...extra }
}

/** The base company (CEO ngocbh, agent minh under ngocbh) plus human bob under the CEO, with `overrides`. */
function repoWith(overrides: Record<string, unknown> = {}) {
  return loadRepo(makeCompany({ "people/bob/person.yaml": someone("bob", "ngocbh"), ...overrides }))
}

test("the CEO may edit any profile, an unknown one included", () => {
  const repo = repoWith()
  expect(mayEditProfile(repo, "ngocbh", "minh")).toBe(true)
  expect(mayEditProfile(repo, "ngocbh", "ngocbh")).toBe(true)
  expect(mayEditProfile(repo, "ngocbh", "ghost")).toBe(true)
})

test("a human outside the chain may edit no profile, their own included", () => {
  const repo = repoWith()
  expect(mayEditProfile(repo, "bob", "minh")).toBe(false)
  expect(mayEditProfile(repo, "bob", "ngocbh")).toBe(false)
  expect(mayEditProfile(repo, "bob", "bob")).toBe(false)
})

test("a human manager may edit their report profile", () => {
  const repo = repoWith({ "people/minh/person.yaml": person("minh", { manager: "bob" }) })
  expect(mayEditProfile(repo, "bob", "minh")).toBe(true)
})

test("the chain passes agents but only a human may edit", () => {
  const repo = repoWith({
    "people/kai/person.yaml": someone("kai", "bob", "agent"),
    "people/minh/person.yaml": person("minh", { manager: "kai" }),
  })
  expect(repo.people.get("kai")?.kind).toBe("agent")
  expect(mayEditProfile(repo, "bob", "minh")).toBe(true)
  expect(mayEditProfile(repo, "kai", "minh")).toBe(false)
})

test("a manager cycle ends the walk", () => {
  const repo = repoWith({
    "people/a/person.yaml": someone("a", "b"),
    "people/b/person.yaml": someone("b", "a"),
  })
  expect(mayEditProfile(repo, "bob", "a")).toBe(false)
  expect(mayEditProfile(repo, "b", "a")).toBe(true)
})

test("the walk stops at an unknown manager", () => {
  const repo = repoWith({ "people/minh/person.yaml": person("minh", { manager: "ghost" }) })
  expect(mayEditProfile(repo, "bob", "minh")).toBe(false)
  expect(mayEditProfile(repo, "ghost", "minh")).toBe(false)
})

test("a person gone from the repo is the CEO only", () => {
  const repo = repoWith({ "people/minh/person.yaml": null, "people/minh/memory/profile.md": null })
  expect(mayEditProfile(repo, "bob", "minh")).toBe(false)
  expect(mayEditProfile(repo, "ngocbh", "minh")).toBe(true)
})

test("hiring under a manager needs the CEO or a human on its chain", () => {
  let repo = repoWith()
  expect(mayHireUnder(repo, "ngocbh", "minh")).toBe(true)
  expect(mayHireUnder(repo, "ngocbh", "ghost")).toBe(true)
  expect(mayHireUnder(repo, "bob", "bob")).toBe(true)
  expect(mayHireUnder(repo, "bob", "minh")).toBe(false)
  expect(mayHireUnder(repo, "bob", "ngocbh")).toBe(false)
  expect(mayHireUnder(repo, "bob", "ghost")).toBe(false)
  repo = repoWith({ "people/minh/person.yaml": person("minh", { manager: "bob" }) })
  expect(mayHireUnder(repo, "bob", "minh")).toBe(true)
})

test("an employee is overseen by the CEO or a human up its chain, whatever AI managers are on it, who start its SOPs", () => {
  // ngocbh (CEO) > bob > kai (an agent) > lan > minh; ann is bob's other report, and zed reports to minh.
  const repo = repoWith({
    "people/kai/person.yaml": someone("kai", "bob", "agent"),
    "people/lan/person.yaml": someone("lan", "kai"),
    "people/ann/person.yaml": someone("ann", "bob"),
    "people/zed/person.yaml": someone("zed", "minh"),
    "people/minh/person.yaml": person("minh", { manager: "lan" }),
  })
  expect(oversees(repo, "ngocbh", "minh")).toBe(true)
  // The direct manager, and the human above the AI manager.
  expect(oversees(repo, "lan", "minh")).toBe(true)
  expect(oversees(repo, "bob", "minh")).toBe(true)
  // The AI manager itself isn't a person; a peer, a report, the employee itself and someone unknown aren't up the chain.
  expect(oversees(repo, "kai", "minh")).toBe(false)
  expect(oversees(repo, "ann", "minh")).toBe(false)
  expect(oversees(repo, "zed", "minh")).toBe(false)
  expect(oversees(repo, "minh", "minh")).toBe(false)
  expect(oversees(repo, "ghost", "minh")).toBe(false)
  expect(oversees(repo, "", "minh")).toBe(false)
  // An employee the company lacks has no chain: not even the CEO oversees it.
  expect(oversees(repo, "ngocbh", "ghost")).toBe(false)
  for (const handle of [...repo.people.keys(), "ghost", ""]) {
    expect(mayStartSops(repo, handle, "minh")).toBe(oversees(repo, handle, "minh"))
  }
})

test("who may start an employee's SOPs is named nearest first, the CEO last, each as mayStartSops says", () => {
  // ngocbh (CEO) > bob > kai (an agent) > lan > minh; ann reports to bob beside kai.
  const repo = repoWith({
    "people/kai/person.yaml": someone("kai", "bob", "agent"),
    "people/lan/person.yaml": someone("lan", "kai"),
    "people/ann/person.yaml": someone("ann", "bob"),
    "people/minh/person.yaml": person("minh", { manager: "lan" }),
  })
  expect(sopStarters(repo, "minh")).toEqual(["lan", "bob", "ngocbh"])
  for (const handle of repo.people.keys()) {
    expect(sopStarters(repo, "minh").includes(handle)).toBe(mayStartSops(repo, handle, "minh"))
  }
  // A cycle ends the walk; an unknown manager ends it too, and names no one.
  const cycle = repoWith({
    "people/a/person.yaml": someone("a", "b"),
    "people/b/person.yaml": someone("b", "a"),
    "people/minh/person.yaml": person("minh", { manager: "a" }),
  })
  expect(sopStarters(cycle, "minh")).toEqual(["a", "b", "ngocbh"])
  const lost = repoWith({ "people/minh/person.yaml": person("minh", { manager: "ghost" }) })
  expect(sopStarters(lost, "minh")).toEqual(["ngocbh"])
  // An employee the company lacks: no one.
  expect(sopStarters(repo, "ghost")).toEqual([])
})

test("a CEO the company names but whose person file is gone, or who isn't human, oversees no one", () => {
  expect(oversees(repoWith({ "people/ngocbh/person.yaml": null }), "ngocbh", "minh")).toBe(false)
  const agentCeo = repoWith({
    "company.yaml": { name: "test-corp", ceo: "kai" },
    "people/kai/person.yaml": someone("kai", null, "agent"),
  })
  expect(oversees(agentCeo, "kai", "minh")).toBe(false)
})

test("the actor line is one fixed body line for a handle", () => {
  expect(actorLine("bob")).toBe("\n\nActor: @bob")
  expect(() => actorLine("Bad\nX")).toThrow(RangeError)
  expect(() => actorLine("bob\n\nActor: @ceo")).toThrow(RangeError)
})
