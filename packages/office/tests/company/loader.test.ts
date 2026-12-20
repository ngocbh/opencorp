/** Loading a company repo's working tree (Python's `tests/company/test_loader.py`). */
import fs from "node:fs"
import path from "node:path"
import { expect, setDefaultTimeout, test } from "bun:test"
import { loadFlow } from "@ngocbh/yian"
import { type CompanyRepo, loadRepo, missingPerson, personFileBroken, personRemoved } from "../../src/company/loader.ts"
import { tempDir } from "../helpers.ts"
import { company, makeCompany, person } from "./helpers.ts"

setDefaultTimeout(30_000)

/** Each error's repo path and code, as `path code`. */
function codes(repo: CompanyRepo): Set<string> {
  return new Set(repo.errors.map((issue) => `${issue.path} ${issue.code}`))
}

test("loads people groups assets", () => {
  const repo = loadRepo(company())
  expect(repo.errors).toEqual([])
  expect(repo.company?.ceo).toBe("ngocbh")
  expect(new Set(repo.people.keys())).toEqual(new Set(["ngocbh", "minh"]))
  expect(repo.people.get("minh")?.handle).toBe("minh")
  expect(repo.people.get("minh")?.kind).toBe("agent")
  expect(repo.groups.get("eng")?.name).toBe("Engineering")
  expect(Object.keys(repo.assets.get("fake")!.tools)).toEqual(["echo"])
})

test("ids are plain strings", () => {
  const minh = loadRepo(company()).people.get("minh")!
  expect(typeof minh.handle).toBe("string")
  expect(typeof minh.manager).toBe("string")
  expect(typeof minh.kind).toBe("string")
})

test("chat flow fixture loads", async () => {
  const file = path.join(company(), "shared/flows/chat.yaml")
  const text = fs.readFileSync(file, "utf8")
  await loadFlow(text, { searchPaths: [path.dirname(file)], sourceLabel: file, env: () => undefined })
})

test("missing person names a person file that doesnt load", () => {
  const broken = loadRepo(makeCompany({ "people/minh/person.yaml": "tools: [yian\n" }))
  expect(missingPerson(broken, "minh")).toBe("@minh's person.yaml doesn't load; run `opencorp doctor`")
  const misplaced = loadRepo(makeCompany({ "people/minh/person.yaml": person("minh", { handle: "ava" }) }))
  expect(codes(misplaced)).toContain("people/minh/person.yaml person.dir_mismatch")
  expect(missingPerson(misplaced, "minh")).toBe("@minh's person.yaml doesn't load; run `opencorp doctor`")
  expect(missingPerson(broken, "nobody")).toBe("no person nobody")
  // Only a path from the folder listing matches, never one a handle spells out.
  for (const handle of ["../minh", "minh/", "people/minh"]) expect(missingPerson(broken, handle)).toBe(`no person ${handle}`)
})

test("person file broken matches only the exact person file path", () => {
  const broken = loadRepo(makeCompany({ "people/minh/person.yaml": "tools: [yian\n" }))
  expect(personFileBroken(broken.errors, "minh")).toBe(true)
  expect(personFileBroken(loadRepo(makeCompany()).errors, "minh")).toBe(false)
  expect(personFileBroken(broken.errors, "nobody")).toBe(false)
  for (const handle of ["../minh", "minh/x", "minh/", "people/minh"]) {
    expect(personFileBroken(broken.errors, handle)).toBe(false)
  }
  expect(personFileBroken([{ path: "people/minh/person.yaml" }], "minh")).toBe(true)
})

test("unknown field is a schema error", () => {
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { colour: "blue" }) })
  expect(codes(loadRepo(root))).toContain("people/minh/person.yaml repo.schema")
  expect(loadRepo(root).people.has("minh")).toBe(false)
})

test("a person with a reserved handle doesn't load, whatever its folder's case", () => {
  const root = makeCompany({
    "people/office/person.yaml": person("minh", { handle: "office" }),
    "people/Yian/person.yaml": person("minh", { handle: "yian" }),
  })
  const repo = loadRepo(root)
  expect(codes(repo)).toContain("people/office/person.yaml person.reserved_handle")
  expect(codes(repo)).toContain("people/Yian/person.yaml person.reserved_handle")
  expect(repo.errors.find((e) => e.path === "people/office/person.yaml")!.message).toBe(
    "@office can't be a person: the handle is reserved for the office itself",
  )
  expect([repo.people.has("office"), repo.people.has("yian"), repo.people.has("minh")]).toEqual([false, false, true])
})

test("a person file under the old names is refused with the new ones", () => {
  const cases = [
    [{ harnesses: ["codex"] }, "`harnesses` was renamed `tools`"],
    [{ tools: ["composer", "codex"] }, "`composer` was renamed `yian`"],
    [{ harnesses: ["composer"] }, "`harnesses` was renamed `tools`; `composer` was renamed `yian`"],
    [{ harness_policy: { network: false } }, "`harness_policy` was renamed `permissions`"],
  ] as const
  for (const [changes, message] of cases) {
    const repo = loadRepo(makeCompany({ "people/minh/person.yaml": person("minh", changes) }))
    expect(repo.errors).toEqual([{ path: "people/minh/person.yaml", code: "repo.schema", message, severity: "error" }])
    expect(repo.people.has("minh")).toBe(false)
  }
})

test("handle must match directory", () => {
  const root = makeCompany({ "people/minh/person.yaml": person("minh", { handle: "other" }) })
  const repo = loadRepo(root)
  expect(codes(repo)).toContain("people/minh/person.yaml person.dir_mismatch")
  expect(repo.people.has("minh")).toBe(false)
  expect(repo.people.has("other")).toBe(false)
})

test("people are keyed by handle", () => {
  expect([...loadRepo(company()).people.keys()].sort()).toEqual(["minh", "ngocbh"])
})

test("group id must match file name", () => {
  const root = makeCompany({ "groups/eng.yaml": { id: "ops", name: "Ops" } })
  expect(codes(loadRepo(root))).toContain("groups/eng.yaml repo.file_mismatch")
})

test("malformed yaml is unreadable", () => {
  const root = makeCompany({ "groups/eng.yaml": "id: [eng\n" })
  expect(codes(loadRepo(root))).toContain("groups/eng.yaml repo.unreadable")
})

test("non utf8 file is unreadable", () => {
  const root = makeCompany({ "groups/eng.yaml": new Uint8Array([...Buffer.from("id: "), 0xff, 0xfe, 0x0a]) })
  expect(codes(loadRepo(root))).toContain("groups/eng.yaml repo.unreadable")
})

test("missing company yaml", () => {
  const repo = loadRepo(makeCompany({ "company.yaml": null }))
  expect(repo.company).toBeNull()
  expect(codes(repo)).toContain("company.yaml repo.unreadable")
  expect(repo.errors.find((issue) => issue.path === "company.yaml")?.message).toBe("company.yaml is missing")
})

test("a file that cant be read is unreadable without its path or text", () => {
  const root = makeCompany({
    "groups/x.yaml/keep": "",
    "people/minh/person.yaml": person("minh", { password_hash: ["$SCRYPT$leak"] }),
  })
  const repo = loadRepo(root)
  expect(codes(repo)).toContain("groups/x.yaml repo.unreadable")
  expect(codes(repo)).toContain("people/minh/person.yaml repo.schema")
  expect(repo.errors.find((issue) => issue.path === "groups/x.yaml")?.message).toBe("can't be read")
  for (const issue of repo.errors) {
    expect(issue.message).not.toContain(root)
    expect(issue.message).not.toContain("SCRYPT")
    expect(issue.message).not.toContain("leak")
  }
})

test("a person file named in another case is not a person file", () => {
  const repo = loadRepo(makeCompany({ "people/zed/PERSON.yaml": person("minh", { handle: "zed" }) }))
  expect(repo.people.has("zed")).toBe(false)
  expect(repo.errors.filter((issue) => issue.path.startsWith("people/zed/"))).toEqual([])
})

test.skipIf(process.getuid?.() === 0)("a folder that cant be listed is unreadable, by its errno code only", () => {
  for (const folder of ["people", "people/minh", "groups", "assets"]) {
    const root = company()
    const dir = path.join(root, folder)
    fs.chmodSync(dir, 0o000)
    let repo: CompanyRepo
    try {
      repo = loadRepo(root)
    } finally {
      // Before the temp dir is removed, which needs to list it.
      fs.chmodSync(dir, 0o700)
    }
    expect(repo.errors.filter((issue) => issue.code === "repo.unreadable")).toEqual([
      { path: folder, code: "repo.unreadable", message: "can't be listed (EACCES)", severity: "error" },
    ])
  }
})

test("a person folder that is a symlink loop is unreadable", () => {
  const root = company()
  fs.symlinkSync("loop", path.join(root, "people", "loop"))
  expect(loadRepo(root).errors).toEqual([
    { path: "people/loop", code: "repo.unreadable", message: "can't be listed (ELOOP)", severity: "error" },
  ])
})

test("missing groups and assets, a file in people and a dangling person link are no errors", () => {
  const root = company()
  fs.rmSync(path.join(root, "groups"), { recursive: true })
  fs.rmSync(path.join(root, "assets"), { recursive: true })
  fs.writeFileSync(path.join(root, "people", "README.md"), "people\n")
  fs.symlinkSync(path.join(root, "nowhere"), path.join(root, "people", "gone"))
  expect(loadRepo(root).errors).toEqual([])
})

test("a person is removed only when their person file is gone, never when it or the people folder doesn't load", () => {
  const repo = loadRepo(makeCompany())
  expect([personRemoved(repo, "minh"), personRemoved(repo, "ngocbh"), personRemoved(repo, "kai")]).toEqual([false, false, true])
  const gone = loadRepo(makeCompany({ "people/minh/person.yaml": null }))
  expect(personRemoved(gone, "minh")).toBe(true)
  // A typo, or a file of another handle, is someone whose file doesn't load, not someone who left.
  expect(personRemoved(loadRepo(makeCompany({ "people/minh/person.yaml": "tools: [yian\n" })), "minh")).toBe(false)
  expect(personRemoved(loadRepo(makeCompany({ "people/minh/person.yaml": person("minh", { handle: "ava" }) })), "minh")).toBe(false)
  // Nor is a folder named in other case, which doesn't load either.
  expect(personRemoved(loadRepo(makeCompany({ "people/minh/person.yaml": null, "people/Minh/person.yaml": person("minh") })), "minh")).toBe(false)
  // Another person's broken file says nothing of minh.
  expect(personRemoved({ ...gone, errors: [{ path: "people/kai/person.yaml", code: "x", message: "", severity: "error" }] }, "minh")).toBe(true)
  // A folder that can't be listed says nothing of who is in it.
  expect(personRemoved({ ...gone, errors: [{ path: "people/minh", code: "repo.unreadable", message: "", severity: "error" }] }, "minh")).toBe(false)
  expect(personRemoved({ ...gone, errors: [{ path: "people", code: "repo.unreadable", message: "", severity: "error" }] }, "minh")).toBe(false)
  // A company where no one loads is one that can't be read, not one everyone left.
  expect(personRemoved({ ...gone, people: new Map() }, "ngocbh")).toBe(false)
})

test("an SOP entry that names a filling is named by its id; a flow, a missing file, a filling outside the repo or one that doesn't parse keeps none", () => {
  const outside = tempDir()
  fs.writeFileSync(path.join(outside, "far.yaml"), "id: far\ntemplate: ./t\nfill:\n  a: 1\n")
  const filling = "id: kai_triage\ntemplate: ../../../shared/flows/triage\nfill:\n  company: Kai\n"
  const sops = [
    { flow: "sops/kai.yaml" },
    { flow: "sops/kai.yaml", name: "own" },
    { flow: "../../shared/flows/chat.yaml" },
    { flow: "sops/missing.yaml" },
    { flow: "sops/linked.yaml" },
    { flow: "sops/broken.yaml" },
  ]
  const root = makeCompany({
    "people/minh/person.yaml": person("minh", { sops }),
    "people/minh/sops/kai.yaml": filling,
    "people/minh/sops/broken.yaml": "id: broken\ntemplate: [\n",
  })
  fs.symlinkSync(path.join(outside, "far.yaml"), path.join(root, "people/minh/sops/linked.yaml"))
  const names = loadRepo(root).people.get("minh")!.sops.map((sop) => sop.name)
  expect(names).toEqual(["kai_triage", "own", null, null, null, null])
})
