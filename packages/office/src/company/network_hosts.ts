/** Adding a host to an employee's list (`harness_policy.network.hosts` in `person.yaml`), as a host card's "always"
 *  does. The owner writes that file by hand, so the host is inserted into its text, and every other byte stays. */
import type { Person } from "@opencorp/protocol"
import { listsHost, parseGrant, publicName } from "../util/hosts.ts"
import { actorLine } from "./access.ts"
import { appendToList, readYaml } from "./flow_yaml.ts"
import type { CompanyGit } from "./git.ts"
import { asOverseer, cloneFile, RulesRefused, writeFile } from "./overseen.ts"

const PERSON_FILE = "person.yaml"

/** Whether `person`'s commands may reach public name `host` on every port without asking. */
export function opensHost(person: Pick<Person, "harness_policy"> | undefined, host: string): boolean {
  const network = person?.harness_policy?.network
  if (typeof network !== "object") return network === true
  return listsHost(parseGrant({ hosts: network.hosts ?? [], localhost: false }).grant, host)
}

/** Commits exact public name `host` to `handle`'s list as `by`'s; nothing when HEAD opens it already (`opensHost`).
 *  Refuses (`RulesRefused`) someone who doesn't oversee `handle` (`asOverseer`), and a file the host can't be added to
 *  with nothing else changed: no host list there, one that other keys share, or changes nobody committed. */
export async function addHost(git: CompanyGit, handle: string, host: string, by: string): Promise<void> {
  if (publicName(host) !== host) throw new RulesRefused("refused", "only a public host name can be added")
  await asOverseer(git, handle, by, "host list", async (locked) => {
    const rel = `people/${handle}/${PERSON_FILE}`
    const entry = await git.entry(rel)
    const head = entry?.type === "file" ? await git.readBlob(entry.blob) : null
    const before = cloneFile(git.root, handle, PERSON_FILE, head)
    if (head === null) throw new RulesRefused("refused", `${rel} can't be read`)
    // `asOverseer` loaded the employee from these bytes, so they read as YAML.
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(head)
    if (opensHost(readYaml(text) as Person, host)) return
    const added = appendToList(text, ["harness_policy", "network", "hosts"], host)
    if (added === null) throw new RulesRefused("refused", `add it to ${rel} by hand`)
    const subject = `Hosts: allow ${JSON.stringify(host)} for @${handle} (from @${by}'s approval)`
    await writeFile(locked, git, handle, PERSON_FILE, added, subject + actorLine(by), before)
  })
}
