/** An "always" on a host card: the one host added to an employee's list in `person.yaml`, committed as who allowed it,
 *  with the rest of the file as its owner wrote it. */
import fs from "node:fs"
import path from "node:path"
import { expect, setDefaultTimeout, test } from "bun:test"
import { CompanyGit } from "../../src/company/git.ts"
import { loadRepo } from "../../src/company/loader.ts"
import { addHost } from "../../src/company/network_hosts.ts"
import { RulesRefused } from "../../src/company/overseen.ts"
import { tempDir } from "../helpers.ts"
import { git, makeCompany } from "./helpers.ts"

setDefaultTimeout(30_000)

const HOST = "registry.yarnpkg.com"
const FILE = "people/minh/person.yaml"
const HEAD = "# Minh\nhandle: minh\nname: Minh # display\nkind: agent\ntitle: Engineer\nmanager: lan\ngroups: [eng,  ]\n"

/** A company whose CEO is ngocbh, where minh (`text`, his person.yaml) reports to lan, and ann is beside them. */
function company(text: string) {
  const dir = tempDir()
  const human = (handle: string) => ({ handle, name: handle, kind: "human", title: "Lead", manager: "ngocbh" })
  const files = { [FILE]: text, "people/lan/person.yaml": human("lan"), "people/ann/person.yaml": human("ann") }
  const root = makeCompany(files, dir)
  const file = path.join(root, FILE)
  return { root, g: new CompanyGit(root, path.join(dir, "worktrees")), read: () => fs.readFileSync(file, "utf8"), file }
}

/** `network` of minh's person as the office loads it. */
const network = (root: string) => loadRepo(root).people.get("minh")?.harness_policy?.network
const count = (root: string) => Number(git(root, "rev-list", "--count", "HEAD"))

/** The refusal of `change`. */
async function refusal(change: Promise<void>): Promise<RulesRefused> {
  const error = await change.catch((error: unknown) => error)
  expect(error).toBeInstanceOf(RulesRefused)
  return error as RulesRefused
}

// Each layout as written, and as it must read once the host is added: every other byte the owner's.
test.each([
  [
    "a block list with comments",
    "harness_policy:\n  filesystem:\n    write: workspace  # writes\n  network:\n    hosts:\n      - registry.npmjs.org     # npm\n      # git\n" +
      '      - "*.github.com"   # all\n\n    ask: true   # cards\n\n# end\ntools: [codex,   claude]\n',
    '      - "*.github.com"   # all\n',
    `      - "*.github.com"   # all\n      - ${HOST}\n`,
  ],
  [
    "a block list at its key's indent",
    "harness_policy:\n  network:\n    hosts:\n    - a.example.com\n    ask: true\n",
    "    - a.example.com\n",
    `    - a.example.com\n    - ${HOST}\n`,
  ],
  [
    "no newline at the end",
    "harness_policy:\n  network:\n    ask: true\n    hosts:\n      - a.example.com",
    "      - a.example.com",
    `      - a.example.com\n      - ${HOST}`,
  ],
  [
    "a comment after the last item",
    "harness_policy:\n  network:\n    ask: true\n    hosts:\n      - a.example.com\n      # - b.example.com  (off)\ntools: []\n",
    "      - a.example.com\n",
    `      - a.example.com\n      - ${HOST}\n`,
  ],
  [
    "a flow list",
    "harness_policy:\n  network: {hosts: [a.example.com, 'b.example.com'], ask: true} # n\n",
    "'b.example.com'",
    `'b.example.com', ${HOST}`,
  ],
  [
    "a flow list over lines",
    "harness_policy:\n  network:\n    hosts: [\n      a.example.com, # one\n      b.example.com, # two\n    ]\n    ask: true\n",
    "b.example.com,",
    `b.example.com, ${HOST},`,
  ],
  ["an empty list", "harness_policy:\n  network:\n    hosts: []  # none\n    ask: true\n", "[]", `[${HOST}]`],
  [
    "no list",
    "harness_policy:\n  network:\n    # ask me\n    ask: true # yes\ntools: []\n",
    "    ask: true # yes\n",
    `    ask: true # yes\n    hosts: [${HOST}]\n`,
  ],
  ["no list, in a flow map", "harness_policy: {network: {ask: true}}\n", "{ask: true}", `{ask: true, hosts: [${HOST}]}`],
])("adding a host to %s changes nothing else in the file", async (_layout, text, from, to) => {
  for (const eol of ["\n", "\r\n"]) {
    const lines = (part: string) => part.replaceAll("\n", eol)
    const { root, g, read } = company(lines(HEAD + text))
    const before = network(root) as { hosts: string[] }
    expect(before).toMatchObject({ ask: true })
    await addHost(g, "minh", HOST, "lan")
    expect(read()).toBe(lines((HEAD + text).replace(from, () => to)))
    expect(network(root)).toEqual({ ...before, hosts: [...before.hosts, HOST] } as never)
    expect(git(root, "status", "--porcelain")).toBe("")
  }
})

const ASKS = `${HEAD}harness_policy:\n  network:\n    hosts: [a.example.com]\n    ask: true\n`

test("the commit names the host, the employee and who allowed it", async () => {
  const { root, g } = company(ASKS)
  await addHost(g, "minh", HOST, "lan")
  expect(git(root, "log", "-1", "--format=%s%n%b")).toBe(
    `Hosts: allow "${HOST}" for @minh (from @lan's approval)\nActor: @lan`,
  )
  expect(git(root, "show", "--name-only", "--format=", "HEAD")).toBe(FILE)
})

test.each([
  ["the host itself", `${HEAD}harness_policy: {network: {hosts: [${HOST}], ask: true}}\n`],
  ["a wildcard over it", `${HEAD}harness_policy: {network: {hosts: ["*.yarnpkg.com"], ask: true}}\n`],
  ["every host", `${HEAD}harness_policy: {network: true}\n`],
])("a host HEAD already opens through %s commits nothing", async (_what, text) => {
  const { root, g, read } = company(text)
  await addHost(g, "minh", HOST, "ngocbh")
  expect([count(root), read()]).toEqual([1, text])
})

test("a host listed for one port is added for every port", async () => {
  const { root, g } = company(`${HEAD}harness_policy: {network: {hosts: ["${HOST}:443"], ask: true}}\n`)
  await addHost(g, "minh", HOST, "ngocbh")
  expect(network(root)).toMatchObject({ hosts: [`${HOST}:443`, HOST] })
})

test("someone who doesn't oversee the employee at HEAD adds nothing", async () => {
  const { root, g } = company(ASKS)
  for (const by of ["ann", "minh", "ghost"]) {
    const refused = await refusal(addHost(g, "minh", HOST, by))
    expect([refused.code, refused.message]).toEqual([
      "forbidden", "only the CEO or someone @minh reports to, directly or up the chain, may change @minh's host list",
    ])
  }
  expect(count(root)).toBe(1)
})

test.each([
  ["a list another key shares", `${HEAD}harness_policy:\n  network:\n    hosts: &h\n      - a.example.com\n    ask: true\n  mcp_servers: *h\n`],
  ["a list written elsewhere", `${HEAD}tools: &h [codex]\nharness_policy:\n  network:\n    hosts: *h\n    ask: true\n`],
  ["no network", `${HEAD}harness_policy: {network: false}\n`],
  ["no policy", HEAD],
])("%s isn't edited: the owner is sent to the file", async (_what, text) => {
  const { root, g, read } = company(text)
  const refused = await refusal(addHost(g, "minh", HOST, "ngocbh"))
  expect([refused.code, refused.message]).toEqual(["refused", `add it to ${FILE} by hand`])
  expect([count(root), read()]).toEqual([1, text])
})

test("a file with changes nobody committed is refused, and they stay", async () => {
  const { root, g, file, read } = company(ASKS)
  fs.writeFileSync(file, `${ASKS}# mine\n`)
  const refused = await refusal(addHost(g, "minh", HOST, "ngocbh"))
  expect(refused.message).toBe(`${FILE} has changes nobody committed; commit or discard them first`)
  expect([count(root), read()]).toEqual([1, `${ASKS}# mine\n`])
})

test.each(["*.yarnpkg.com", "127.0.0.1", "a.com:443", "a.com, b.com", "a.com\n- b.com", "localhost"])(
  "only an exact public name is ever added [%j]",
  async (host) => {
    const { root, g } = company(ASKS)
    expect((await refusal(addHost(g, "minh", host, "ngocbh"))).code).toBe("refused")
    expect(count(root)).toBe(1)
  },
)
