/** What a harness is told of its session's browser. */
import { expect, test } from "bun:test"
import { browserNote } from "../../../src/runtime/sandbox/session_browsers.ts"
import { parseGrant } from "../../../src/util/hosts.ts"

test("a host list's note names the hosts, the error a refused host shows, and the setting the owner changes", () => {
  const { grant } = parseGrant({ hosts: ["example.com", "*.github.com", "registry.npmjs.org:443"], localhost: true })
  expect(browserNote("minh", grant)).toBe(
    "You have a browser: the browser tools. It starts empty each time and is signed in nowhere."
    + " It reaches only what @minh's host list does: example.com, *.github.com, registry.npmjs.org:443, and apps on"
    + " this machine's localhost. It opens no file:// address."
    + " A page on any other host fails with a connection error such as net::ERR_TUNNEL_CONNECTION_FAILED: that is the"
    + " office refusing the host, not an outage, so don't retry it."
    + " The owner can add hosts under permissions.network.hosts in people/minh/person.yaml, for new chats.",
  )
})

test("a note names localhost alone, or the hosts alone, and at most twenty of a long list", () => {
  const only = (input: { hosts: string[]; localhost: boolean }) => /does: (.*?)\. It opens/.exec(browserNote("minh", parseGrant(input).grant))![1]
  expect(only({ hosts: [], localhost: true })).toBe("apps on this machine's localhost")
  expect(only({ hosts: ["example.com"], localhost: false })).toBe("example.com")
  const many = Array.from({ length: 23 }, (_, i) => `h${i}.example.com`)
  expect(only({ hosts: many, localhost: false })).toBe(`${many.slice(0, 20).join(", ")} and 3 more`)
})

test("with every host, the note says so and names no setting", () => {
  expect(browserNote("minh", true)).toBe(
    "You have a browser: the browser tools. It starts empty each time and is signed in nowhere."
    + " It reaches every host but the office's own ports on this machine, and opens no file:// address.",
  )
})
