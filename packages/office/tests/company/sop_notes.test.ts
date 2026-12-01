/** GitSopNotes: an SOP's notes, sops/<name>/memory/ in the company clone, as yian's FileMemory; a run reads them, and
 *  each change the office applies for it is committed, as the office's author. */
import fs from "node:fs"
import path from "node:path"
import { expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test"
import { type Author, ChangeIdReusedError, FileMemory, type MemorySession, memoryErrorKind } from "@ngocbh/yian"
import type { JsonObject } from "@ngocbh/yian/run"
import { isPermanentToolError, isReportedToolError } from "@ngocbh/yian/tools"
import { CompanyGit } from "../../src/company/git.ts"
import { GitSopNotes, NOTES_SETTINGS, notesMessage, SopNotesUnreadable } from "../../src/company/sop_notes.ts"
import { tempDir } from "../helpers.ts"
import { company, failingGit, git, recordingGit, stashPopConflict } from "./helpers.ts"

setDefaultTimeout(30_000)

const SIGNAL = new AbortController().signal
const FOLDER = "sops/fix-bugs/memory"
const THREAD = "fix-bugs r1"
/** The office's author of a change minh's run r1 makes. */
const MINH: Author = { kind: "agent", name: "minh", run: "r1" }
const APPEND: JsonObject = { op: "append", path: "MEMORY.md", text: "Run the tests first." }

/** A base company in a fresh temp dir, a `CompanyGit` on it, and the notes of the SOP fix-bugs. */
function setup() {
  const dir = tempDir()
  const root = company(dir)
  const g = new CompanyGit(root, path.join(dir, "worktrees"))
  return { dir, root, g, notes: new GitSopNotes(g, "fix-bugs") }
}

/** Writes `text` to `rel` in `root`, making its folders, and commits it as `message`. */
function commitText(root: string, rel: string, text: string, message: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  fs.writeFileSync(path.join(root, rel), text)
  git(root, "add", rel)
  git(root, "commit", "-q", "-m", message)
}

const subject = (root: string) => git(root, "log", "-1", "--format=%s")
const count = (root: string) => Number(git(root, "rev-list", "--count", "HEAD"))
const read = (root: string, rel = `${FOLDER}/MEMORY.md`) => fs.readFileSync(path.join(root, rel), "utf8")

/** What `promise` rejects with, or null if it fulfils. */
const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (caught: unknown) => caught,
  )

/** A session of thread `THREAD` on the notes, as a run opens it. */
async function opened(notes: GitSopNotes, thread = THREAD): Promise<MemorySession> {
  return await notes.memory(thread).open({ create: true, itemType: null, signal: SIGNAL })
}

/** `change` applied in `session` as change `id` by `author`. */
const apply = (session: MemorySession, id: string, change = APPEND, author = MINH) =>
  session.apply({ id, change, author, signal: SIGNAL })

test("the settings are fixed and give every cap", () => {
  expect(NOTES_SETTINGS).toEqual({
    maxFileChars: 100_000,
    maxRecallChars: 8_000,
    maxTotalChars: 1_000_000,
    maxHistoryChars: 1_000_000,
    maxFiles: 1_000,
    maxDepth: 4,
    maxReadChars: 20_000,
    maxResults: 100,
    maxUndo: 100,
    maxChangeIds: 10_000,
    lockTimeoutMs: 30_000,
  })
})

test("constructor does no io", () => {
  const dir = tempDir()
  const recording = recordingGit(dir)
  const g = new CompanyGit(path.join(dir, "missing"), path.join(dir, "worktrees"), { git: recording.git })
  new GitSopNotes(g, "fix-bugs").memory(THREAD)
  expect(recording.calls()).toEqual([])
  expect(fs.existsSync(path.join(dir, "missing"))).toBe(false)
})

test.each([[""], [".."], ["../people"], ["a/b"], ["Fix"], ["a--b"], ["x".repeat(65)]])(
  "constructor refuses a name that isn't an SOP name [%s]",
  (name) => {
    const g = new CompanyGit(path.join(tempDir(), "missing"), path.join(tempDir(), "worktrees"))
    expect(() => new GitSopNotes(g, name)).toThrow(/not an SOP name/)
  },
)

test("a run opens the notes as yian's FileMemory, the SOP's identity with MEMORY.md as its index, made when missing", async () => {
  const { root, notes } = setup()
  const memory = notes.memory(THREAD)
  expect((memory.constructor as typeof FileMemory).contract).toBe(FileMemory.contract)
  const session = await memory.open({ create: true, itemType: null, signal: SIGNAL })
  expect([session.created, session.info.identity, session.info.settings.index]).toEqual([true, "sops/fix-bugs", "MEMORY.md"])
  expect(session.info.settings).toMatchObject({ max_file_chars: 100_000n, max_recall_chars: 8_000n })
  expect((await session.snapshot()).recall.text).toBe("")
  await session.close()
  for (const rel of ["sops", "sops/fix-bugs", FOLDER]) expect(fs.lstatSync(path.join(root, rel)).isDirectory()).toBe(true)
  // Nothing to commit: the memory's own files are ignored.
  expect(git(root, "status", "--porcelain", "--untracked-files=all")).toBe("")
})

test("a change is committed as the thread's, by the office's author, with only the changed file", async () => {
  const { root, notes } = setup()
  // Another dirty file and another note in the folder, already committed, stay as they are.
  commitText(root, `${FOLDER}/repos.md`, "# Repos\n", "repos")
  fs.writeFileSync(path.join(root, "groups/eng.yaml"), "id: eng\nname: Eng\nparent: null\nhead: null\n")
  const session = await opened(notes)
  const head = count(root)
  const applied = await apply(session, "r1/r1/work/1/0")
  expect(applied).toMatchObject({ ok: true, result: { path: "MEMORY.md" } })
  expect(read(root)).toBe("Run the tests first.")
  expect(count(root)).toBe(head + 1)
  expect(subject(root)).toBe("notes(sops/fix-bugs): fix-bugs r1 (@minh)")
  expect(git(root, "show", "--name-only", "--format=", "HEAD")).toBe(`${FOLDER}/MEMORY.md`)
  expect(git(root, "status", "--porcelain")).toBe("M groups/eng.yaml")
  const own = await notes.fileMemory().open({ create: false, itemType: null, signal: SIGNAL })
  expect((await own.history({ limit: 5 })).map((c) => [c.id, c.op, c.author])).toEqual([["r1/r1/work/1/0", "append", MINH]])
  await own.close()
  await session.close()
})

test("a hand edit in the notes is committed first, as a hand edit", async () => {
  const { root, notes } = setup()
  const session = await opened(notes)
  fs.writeFileSync(path.join(root, FOLDER, "MEMORY.md"), "By hand.\n")
  await apply(session, "r1/c-1")
  expect(git(root, "log", "-2", "--format=%s").split("\n")).toEqual([
    "notes(sops/fix-bugs): fix-bugs r1 (@minh)",
    "notes(sops/fix-bugs): hand edit",
  ])
  expect(git(root, "show", "HEAD~1:" + `${FOLDER}/MEMORY.md`)).toBe("By hand.")
  expect(read(root)).toBe("By hand.\nRun the tests first.")
  await session.close()
})

test("an undo is committed, and puts the file back", async () => {
  const { root, notes } = setup()
  const session = await opened(notes)
  await apply(session, "r1/c-1")
  const undone = await session.undo({ id: "r1/u-1", changeId: "r1/c-1", author: MINH, signal: SIGNAL })
  expect(undone).toMatchObject({ ok: true, result: { path: "MEMORY.md" } })
  expect(fs.existsSync(path.join(root, FOLDER, "MEMORY.md"))).toBe(false)
  expect(subject(root)).toBe("notes(sops/fix-bugs): fix-bugs r1 (@minh)")
  expect(git(root, "status", "--porcelain")).toBe("")
  expect(git(root, "ls-files", FOLDER)).toBe("")
  await session.close()
})

test("a change id sent again is one change: its first outcome and no commit; with another change, refused", async () => {
  const { root, notes } = setup()
  const session = await opened(notes)
  const first = await apply(session, "r1/c-1")
  const head = count(root)
  // A second session, as a resumed run's, replays the change.
  const again = await opened(notes)
  expect(await apply(again, "r1/c-1")).toEqual(first)
  expect(read(root)).toBe("Run the tests first.")
  expect(count(root)).toBe(head)
  const error = await rejection(apply(again, "r1/c-1", { op: "append", path: "MEMORY.md", text: "other" }))
  expect(error).toBeInstanceOf(ChangeIdReusedError)
  expect(memoryErrorKind(error)).toBe("change_id_reused")
  expect(read(root)).toBe("Run the tests first.")
  await session.close()
  await again.close()
})

test("a change the memory refuses is no commit, and the model reads why", async () => {
  const { root, notes } = setup()
  const session = await opened(notes)
  const head = count(root)
  const refused = await apply(session, "r1/c-1", { op: "create", path: "../people/minh/memory/profile.md", text: "x" })
  expect(refused.ok).toBe(false)
  expect(count(root)).toBe(head)
  expect(read(root, "people/minh/memory/profile.md")).toBe("# Minh, Engineer\n")
  await session.close()
})

test("the notes of two SOPs are apart", async () => {
  const { root, g, notes } = setup()
  const fix = await opened(notes)
  const triage = await opened(new GitSopNotes(g, "triage"), "triage r1")
  await apply(fix, "r1/c-1")
  await apply(triage, "r1/c-1", { op: "append", path: "MEMORY.md", text: "Label first." })
  expect([read(root), read(root, "sops/triage/memory/MEMORY.md")]).toEqual(["Run the tests first.", "Label first."])
  expect(subject(root)).toBe("notes(sops/triage): triage r1 (@minh)")
  await fix.close()
  await triage.close()
})

/** Moves `rel` out of the repo, to `outside`, and puts a symlink to it (or a file) in its place. */
function replace(root: string, rel: string, outside: string, kind: "a symlink" | "a file"): void {
  fs.renameSync(path.join(root, rel), outside)
  if (kind === "a symlink") fs.symlinkSync(outside, path.join(root, rel))
  else fs.writeFileSync(path.join(root, rel), "x\n")
}

const FOLDERS = [
  ["sops", "a symlink", "sops is a symlink, not a folder"],
  ["sops/fix-bugs", "a symlink", "sops/fix-bugs is a symlink, not a folder"],
  [FOLDER, "a symlink", `${FOLDER} is a symlink, not a folder`],
  [FOLDER, "a file", `${FOLDER} is not a folder`],
] as const

test.each(FOLDERS)("a run can't open the notes when %s is %s", async (rel, kind, message) => {
  const { dir, root, notes } = setup()
  await (await opened(notes)).close()
  const outside = path.join(dir, "outside")
  replace(root, rel, outside, kind)
  const error = await rejection(opened(notes))
  expect(error).toBeInstanceOf(SopNotesUnreadable)
  expect((error as Error).message).toBe(message)
  expect(() => notes.fileMemory()).toThrow(message)
})

test.each(FOLDERS)("a change is refused, writing nothing, when %s turned %s after the run opened the notes", async (rel, kind, message) => {
  const { dir, root, notes } = setup()
  const session = await opened(notes)
  const outside = path.join(dir, "outside")
  replace(root, rel, outside, kind)
  const head = git(root, "rev-parse", "HEAD")
  for (const call of [apply(session, "r1/c-1"), session.undo({ id: "r1/u-1", changeId: "r1/c-0", author: MINH, signal: SIGNAL })]) {
    const error = await rejection(call)
    expect(error).toBeInstanceOf(SopNotesUnreadable)
    expect((error as Error).message).toBe(message)
  }
  expect(git(root, "rev-parse", "HEAD")).toBe(head)
  const written = fs.readdirSync(outside, { recursive: true }).map(String).filter((p) => p.endsWith("MEMORY.md"))
  expect(written).toEqual([])
})

test("a symlinked sops folder is never followed to make the notes", async () => {
  const { dir, root, notes } = setup()
  const outside = path.join(dir, "elsewhere")
  fs.mkdirSync(outside)
  fs.symlinkSync(outside, path.join(root, "sops"))
  const error = await rejection(opened(notes))
  expect((error as Error).message).toBe("sops is a symlink, not a folder")
  expect(fs.readdirSync(outside)).toEqual([])
})

test("while the company repo is busy a change is a refusal the model reads and may try again, and nothing is written", async () => {
  const { root, notes } = setup()
  const session = await opened(notes)
  fs.writeFileSync(path.join(root, ".git", "MERGE_HEAD"), git(root, "rev-parse", "HEAD") + "\n")
  const head = git(root, "rev-parse", "HEAD")
  const error = await rejection(apply(session, "r1/c-1"))
  expect([isReportedToolError(error), isPermanentToolError(error)]).toEqual([true, false])
  expect((error as Error).message).toBe(
    "the company repo is busy; try again later",
  )
  expect(fs.existsSync(path.join(root, FOLDER, "MEMORY.md"))).toBe(false)
  expect(git(root, "rev-parse", "HEAD")).toBe(head)
  // Once the merge is over, the same change applies.
  fs.rmSync(path.join(root, ".git", "MERGE_HEAD"))
  expect((await apply(session, "r1/c-1")).ok).toBe(true)
  await session.close()
})

test("a change to notes with an unresolved conflict is refused and the conflict kept", async () => {
  const { root, notes } = setup()
  commitText(root, `${FOLDER}/MEMORY.md`, "# Notes\n", "notes")
  const session = await opened(notes)
  stashPopConflict(root, `${FOLDER}/MEMORY.md`)
  const conflicted = fs.readFileSync(path.join(root, FOLDER, "MEMORY.md"))
  const error = await rejection(apply(session, "r1/c-1"))
  expect([isReportedToolError(error), isPermanentToolError(error)]).toEqual([true, false])
  expect((error as Error).message).toBe("the company repo is busy; try again later")
  expect(git(root, "ls-files", "-u")).toContain(`${FOLDER}/MEMORY.md`)
  expect(fs.readFileSync(path.join(root, FOLDER, "MEMORY.md"))).toEqual(conflicted)
  await session.close()
})

test("a run's session never erases the notes or lists their history, and the office never resets them", async () => {
  const { root, notes } = setup()
  const session = await opened(notes)
  await apply(session, "r1/c-1")
  const erase = session.erase({ id: "r1/e-1", target: { path: "MEMORY.md" }, author: MINH, signal: SIGNAL })
  const reset = notes.memory(THREAD).reset({ signal: SIGNAL })
  for (const call of [erase, session.history({ limit: 5 }), reset]) {
    expect(((await rejection(call)) as Error).message).toBe(
      "a run only reads and changes an SOP's notes; it can't erase them, list their history or reset them",
    )
  }
  expect(read(root)).toBe("Run the tests first.")
  await session.close()
})

test("commit messages are one line", () => {
  expect(notesMessage("fix-bugs", "fix-bugs r1", "minh")).toBe("notes(sops/fix-bugs): fix-bugs r1 (@minh)")
  expect(notesMessage("fix-bugs", "r1\n\nCommit-Id: x", "mi\nnh")).toBe("notes(sops/fix-bugs): r1 Commit-Id: x (@mi nh)")
})

test("only a plain member path is ever committed, whatever a change's outcome names", async () => {
  const { root, notes } = setup()
  await (await opened(notes)).close()
  const profile = "people/minh/memory/profile.md"
  fs.writeFileSync(path.join(root, profile), "# Minh\nedited\n")
  const head = count(root)
  for (const member of ["../../people/minh/memory/profile.md", "./MEMORY.md", "a//b.md", "/etc/hosts", "a\0b"]) {
    const outcome = { ok: true, version: "v", result: { path: member } } as const
    expect(await notes.committed(async () => outcome, { id: "r1/c-1", author: MINH, thread: THREAD })).toEqual(outcome)
  }
  // Only the profile's own hand-edit commit: the paths named were never committed.
  expect(count(root)).toBe(head + 1)
  expect(subject(root)).toBe("profile(@minh): hand edit")
})

/** Makes `fs.lstatSync` report `real`'s stat for `lied`, as if a symlink at `lied` were swapped in just after the
 *  notes' folders were checked; undone when the test ends. */
function lieAbout(lied: string, real: string): void {
  const lstat = fs.lstatSync
  const spy = spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) =>
    String(file) === lied ? fs.statSync(real) : (lstat as (...args: unknown[]) => unknown)(file, ...rest)) as typeof fs.lstatSync)
  onTestFinished(() => spy.mockRestore())
}

test("a symlink the folder checks miss is caught once FileMemory resolves its root, and nothing opens there", async () => {
  const { dir, root, notes } = setup()
  await (await opened(notes)).close()
  const outside = path.join(dir, "outside")
  replace(root, FOLDER, outside, "a symlink")
  lieAbout(path.join(root, FOLDER), outside)
  const message = `${FOLDER} resolves to another folder through a symlink`
  expect(() => notes.fileMemory()).toThrow(message)
  const error = await rejection(opened(notes))
  expect([error instanceof SopNotesUnreadable, (error as Error).message]).toEqual([true, message])
})

test("a change is refused, writing nothing, when the notes folder resolves elsewhere by the time it is made", async () => {
  const { dir, root, notes } = setup()
  const session = await opened(notes)
  const outside = path.join(dir, "outside")
  replace(root, FOLDER, outside, "a symlink")
  lieAbout(path.join(root, FOLDER), outside)
  const head = git(root, "rev-parse", "HEAD")
  const error = await rejection(apply(session, "r1/c-1"))
  expect([error instanceof SopNotesUnreadable, (error as Error).message]).toEqual([
    true,
    `${FOLDER} resolves to another folder through a symlink`,
  ])
  expect(fs.existsSync(path.join(outside, "MEMORY.md"))).toBe(false)
  expect(git(root, "rev-parse", "HEAD")).toBe(head)
})

test("the notes work in a repo reached through a symlink", async () => {
  const dir = tempDir()
  const real = company(dir)
  const link = path.join(dir, "link")
  fs.symlinkSync(real, link)
  const notes = new GitSopNotes(new CompanyGit(link, path.join(dir, "worktrees")), "fix-bugs")
  const session = await opened(notes)
  expect((await apply(session, "r1/c-1")).ok).toBe(true)
  expect(subject(real)).toBe("notes(sops/fix-bugs): fix-bugs r1 (@minh)")
  await session.close()
})

test("a change whose commit fails is logged with its id, author and thread, and nothing it holds", async () => {
  const { dir, root } = setup()
  const lines: string[] = []
  const g = new CompanyGit(root, path.join(dir, "worktrees"), {
    git: failingGit(dir, "--cleanup=whitespace", "echo 'fatal: boom MEMORY.md' >&2; exit 128"),
    log: (line) => lines.push(line),
  })
  const session = await opened(new GitSopNotes(g, "fix-bugs"))
  const head = count(root)
  expect((await apply(session, "r1/c-1")).ok).toBe(true)
  expect(count(root)).toBe(head)
  expect(read(root)).toBe("Run the tests first.")
  const logged = lines.filter((line) => line.startsWith("notes("))
  expect(logged).toEqual([
    'notes(sops/fix-bugs): change "r1/c-1" by agent "minh" of run "r1" in "fix-bugs r1" stays uncommitted'
      + " (CompanyGitError); the hand-edit sweep commits it without its author",
  ])
  await session.close()
})

test("a change is refused when the notes folder is gone, and it isn't made again", async () => {
  const { root, notes } = setup()
  const session = await opened(notes)
  fs.rmSync(path.join(root, "sops"), { recursive: true })
  const error = await rejection(apply(session, "r1/c-1"))
  expect([error instanceof SopNotesUnreadable, (error as Error).message]).toEqual([true, `${FOLDER} is gone`])
  expect(fs.existsSync(path.join(root, "sops"))).toBe(false)
})
