/** The SSH-only sandbox: what OpenCorp's `hq` shell may touch as the owner. It gets the network, the owner's SSH and
 *  its own destination's `hq/<name>/ssh`, read-only, but never the model's key or sign-in in hq/, another
 *  destination's folder, OpenCorp's other files, nor the rest of the home.
 *
 *  `~/.ssh` is read-only, as is the owner's ControlPath folder where the profile binds one, so the shell's ssh rides a
 *  connection the owner has open there and can bind no socket of its own: its config says `ControlMaster no`. The
 *  `hq/cm-*` folders, where OpenCorp's own ssh calls keep their masters outside the sandbox, are never mounted, so a
 *  call can't ride or end them, nor plant a socket there that OpenCorp would take for its master. */
import fs from "node:fs"
import path from "node:path"
import { SYSTEM_DIRS } from "./bwrap.ts"
import { existingDir, realPath, UnsafeProfile, within } from "./policy.ts"
import { run, SAFE_PATH } from "./run.ts"
import { SYSTEM_SUBPATHS } from "./seatbelt.ts"
import { isBinary, sealedCopy } from "./sealed.ts"

/** The host `sshFiles` asks about: one no config names, so only its `Host *` and defaults apply. */
const UNKNOWN_HOST = "opencorp-hq"
/** How long `ssh -G` may take, in seconds: it connects nowhere, though a config's `Match exec` runs a command. */
const SSH_G_S = 10
/** The system's ssh config, which the visit's config includes. */
const SYSTEM_SSH_CONFIG = "/etc/ssh/ssh_config"
/** How deep ssh follows Include lines (its READCONF_MAX_DEPTH), and how many files the walk reads at most. */
const MAX_INCLUDE_DEPTH = 16
const MAX_CONFIGS = 256
/** How many entries a scan for hard links reads in one folder tree before it refuses. */
const MAX_SCANNED = 10_000

/** Where, on Linux, a call with a wrapper (`SshPolicyInit.wrapper`) sees the real ssh: the wrapper runs it there. */
export const REAL_SSH = "/run/opencorp/ssh"
/** The folders whose `ssh` the wrapper is mounted over: the shells' PATH and `command -p`'s. */
const SSH_FOLDERS = [...SAFE_PATH.split(":"), "/usr/local/bin", "/bin", "/usr/bin"]

/** What ssh reads a file `ssh -G` names as; `control` is the socket a master listens on (ControlPath). */
export type SshFileKind = "identity" | "certificate" | "known_hosts" | "control"

/** A file `ssh -G` names, as an absolute path. */
export interface SshFile {
  kind: SshFileKind
  path: string
}

export interface SshPolicyInit {
  /** The owner's home as ssh sees it (the passwd entry's): `~/.ssh` is read there. */
  home: string
  /** `<OPENCORP_HOME>/hq`, never bound: the model's sign-in and every destination's folder are in it. */
  hq: string
  /** The destination's `hq/<name>/ssh`: its wrappers, configs and the status file, bound read-only, the only part of
   *  hq that is. */
  hqSsh: string
  /** A private, writable temp folder: the call's TMPDIR and working folder. */
  tmpdir: string
  /** The wrapper's exit-status file under `hqSsh`. */
  statusFile: string
  /** SSH_AUTH_SOCK: a socket, or a link to one. */
  agentSocket?: string | null
  /** A Kerberos ticket cache as KRB5CCNAME names it: a file (`FILE:<path>` or its path), or a KCM socket's path. */
  kerberos?: string | null
  /** `sshFiles`'s answer for the config the call's ssh reads. */
  sshFiles?: readonly SshFile[]
  /** The ssh program the call runs (`findSsh`'s), bound read-only where it lies outside the system's folders. */
  ssh?: string
  /** More read-only paths: tests bind the fake ssh and its Bun here. */
  readOnly?: readonly string[]
  /** Folders bound read-write whole: only a test's own folder, checked by its caller first, which holds its fake ssh
   *  and the state it writes. */
  readWrite?: readonly string[]
  /** On Linux, an ssh wrapper in `hq/<name>/ssh` that runs the real ssh at `REAL_SSH`: mounted over `ssh`, over each `ssh`
   *  in the system's PATH folders and over `wrapperOver`, so whatever path a command runs ssh by, it reaches the
   *  wrapper. Seatbelt can't mount one path over another, so macOS has none. */
  wrapper?: string
  /** More paths to mount the wrapper over: the visit's own wrapper, first on the shells' PATH. */
  wrapperOver?: readonly string[]
}

/** The access one SSH-only call gets: the network, the system as the workspace profile has it plus ssh's and
 *  Kerberos's configuration, and only the paths below. Every path is resolved. */
export class SshPolicy {
  readonly kind = "ssh"
  /** The owner's home: the call's HOME. Only the paths below are mounted in it. */
  readonly home: string
  /** The owner's home as given, and resolved. */
  readonly homes: readonly string[]
  /** The call's TMPDIR and working folder, read-write. */
  readonly tmpdir: string
  /** `<tmpdir>/cm` (0700): a folder where the call's ssh could bind control sockets of its own. */
  readonly controlDir: string
  /** Bound read-only, in this order: `~/.ssh`, the files and ControlPath folder `ssh -G` names that the profile takes
   *  (the constructor says which), the ssh program and a link it was named by, `hq/<name>/ssh`, then the extra paths. */
  readonly readOnly: readonly string[]
  /** Files bound read-write for their data only, never to be removed, renamed or linked, in this order:
   *  `~/.ssh/known_hosts`, the status file, and a ticket file. */
  readonly writable: readonly string[]
  /** Folders bound read-write whole: a test's own folder, and nothing else. */
  readonly readWrite: readonly string[]
  /** On Linux with a wrapper, the files mounted last, each over its target: the real ssh at `REAL_SSH`, as an
   *  execute-only copy in `hq/<name>/ssh/sealed` (`sealedCopy`), so whatever ssh the call runs, the agent's or the
   *  owner's in the shared terminal, runs sealed, its memory (a password typed at it, its session's keys) closed to
   *  every other process there; then the wrapper over every ssh the call could run by path. A real ssh that is no
   *  binary (a script) can't run sealed: it is mounted as it is, with a note. Empty otherwise. */
  readonly sshOver: readonly (readonly [source: string, target: string])[]
  /** The sockets the call may connect to, and do nothing else with: the agent's and a KCM's. */
  readonly sockets: readonly string[]
  /** The folders whose sockets the call may connect to, and do nothing else with: `~/.ssh`, then the owner's
   *  ControlPath folder outside it where the profile binds one. ssh rides a master the owner keeps there. */
  readonly socketFolders: readonly string[]
  /** The agent's socket, where the call finds it (its SSH_AUTH_SOCK), or null. */
  readonly agentSocket: string | null
  /** KRB5CCNAME for a ticket cache that is a file (`FILE:<path>`), or null: a KCM socket is found from krb5.conf. */
  readonly ccache: string | null
  /** On Linux, a copy of each config file ssh reads that someone else owns, in `hq/<name>/ssh/system`, and the file it
   *  stands for, which bubblewrap mounts it over. In bubblewrap's user namespace root's files show as owned by
   *  nobody, and ssh refuses an included config that isn't root's or the user's ("Bad owner or permissions"); a
   *  copy is the user's, 0600. They live in hq/<name>/ssh, which the call can't write, not in its temp folder: the office
   *  writes them, outside the sandbox, so a link the call planted could redirect them. Empty on macOS, where
   *  Seatbelt shows owners as they are. */
  readonly systemConfig: readonly (readonly [copy: string, target: string])[]
  /** The credentials the call can read: each private key `ssh -G` names that exists, in `~/.ssh` or bound beside
   *  it, and a ticket file. The command reader must take them as credential paths, besides the ones it knows, so a
   *  command that reads one asks even where the key's path looks like any other file. */
  readonly credentials: readonly string[]
  /** What the profile left out of the call, each naming the path and why. */
  readonly notes: readonly string[]

  /**
   * Resolves every path (`realPath`) and checks each bind; creates `~/.ssh` (0700), `~/.ssh/known_hosts` and the
   * status file (0600), and `controlDir` (0700) when missing; on Linux writes `systemConfig`'s copies.
   *
   * Throws `UnsafeProfile`, before it creates anything:
   * - for a bind that is or holds `hq` or the home, that is, holds or lies inside hq's connections, `hq/provider.json`,
   *   `hq/auth.json` or the office's connections, or that is a hard link to one of their files; a hard link to one
   *   anywhere in `~/.ssh` or `hq/<name>/ssh`, which are mounted whole, counts too;
   * - for a temp folder inside `hq` or `~/.ssh`, a destination's ssh folder outside `hq`, and a status file outside
   *   that folder;
   * - for a known_hosts, status file or ticket file (bound read-write) that is a link, not a regular file, not the
   *   user's, or has other hard links, and for a `controlDir` that is a link, not a folder, or not the user's.
   *
   * Of `sshFiles`, a file in `~/.ssh` or the system's ssh folder is mounted with it, and a missing one binds
   * nothing. Any other is bound only when it is a regular file the user owns, with no other hard link, outside
   * OpenCorp's home and its company, and not a shell history; the rest get a note. A bound private key brings its
   * `.pub` and `-cert.pub` when they are there, as ssh reads them beside it. A ControlPath's folder outside `~/.ssh`
   * is bound, to connect to, only when it is the user's own folder, mode 0700, outside OpenCorp's home, holding only
   * sockets; another gets a note. ssh prints the ControlPath for a host no config names, so one the owner sets only
   * under a `Host` line isn't found, and ssh then logs in directly. An agent's socket that is no socket, a ticket
   * cache that names no file or socket by its absolute path (a kernel keyring), and either one in OpenCorp's home
   * (the office's own socket is there) get a note too.
   *
   * `ssh` is bound, as the file it resolves to and, when its name is a link, as that name too, wherever either lies
   * outside the system's folders and the temp folder; one that would expose hq, the home, a secret or OpenCorp's
   * files throws, and one that is no regular file gets a note.
   *
   * Throws `Error` when `tmpdir` or the destination's ssh folder is not an existing folder.
   */
  constructor(init: SshPolicyInit) {
    const home = realPath(init.home)
    const hq = realPath(init.hq)
    const office = realPath(path.dirname(init.hq))
    const ssh = realPath(path.join(home, ".ssh"))
    const hqSsh = existingDir("hq/<name>/ssh", init.hqSsh)
    const tmpdir = existingDir("tmpdir", init.tmpdir)
    const knownHosts = path.join(ssh, "known_hosts")
    const statusDir = realPath(path.dirname(init.statusFile))
    const status = path.join(statusDir, path.basename(init.statusFile))
    const controlDir = path.join(tmpdir, "cm")
    const denied = new Denied(home, hq, office)
    const notes: string[] = []
    const credentials: string[] = []

    // The call writes these, so none may reach hq's files or ~/.ssh.
    denied.check(tmpdir, "the temp folder")
    if (within(tmpdir, hq) || within(tmpdir, ssh)) {
      throw new UnsafeProfile(`the SSH-only sandbox's temp folder ${tmpdir} lies in ${within(tmpdir, hq) ? hq : ssh}`)
    }
    // Mounted whole: a link there to hq would bind it.
    denied.check(hqSsh, "hq/<name>/ssh")
    // A link on its way would bind another destination's folder, or its whole one: it must resolve to itself.
    const own = path.join(hq, path.relative(path.resolve(init.hq), path.resolve(init.hqSsh)))
    if (own !== hqSsh || path.dirname(path.dirname(hqSsh)) !== hq || path.basename(hqSsh) !== "ssh") {
      throw new UnsafeProfile(`the SSH-only sandbox's ssh folder ${init.hqSsh} isn't its destination's own ssh folder in ${hq}`)
    }
    if (statusDir !== hqSsh) {
      throw new UnsafeProfile(`the SSH-only sandbox's status file ${status} is not in ${hqSsh}`)
    }
    writableFile(knownHosts, "known_hosts")
    writableFile(status, "the status file")
    const folder = lstat(controlDir)
    if (folder !== undefined) {
      const why = folder.isSymbolicLink()
        ? "is a link"
        : !folder.isDirectory()
          ? "is not a folder"
          : folder.uid !== uid()
            ? "is not the user's"
            : null
      if (why !== null) throw new UnsafeProfile(`the SSH-only sandbox's socket folder ${controlDir} ${why}`)
    }

    const bound: string[] = []
    const company = realPath(path.join(office, "company"))
    const systemSsh = realPath(path.dirname(SYSTEM_SSH_CONFIG))
    /** Whether `real` is OpenCorp's: its home, or its company wherever that lives. */
    const ours = (real: string) => within(real, office) || within(real, company)
    /** Binds `p` (given, resolved as `real`) when it fits, else notes why; true when bound. */
    const take = (p: string, real: string, entry: fs.Stats): boolean => {
      const why = entry.isSymbolicLink()
        ? "it is a link"
        : !entry.isFile()
          ? "it is not a regular file"
          : entry.uid !== uid()
            ? "it is not the user's"
            : entry.nlink !== 1
              ? "it has other hard links"
              : ours(real)
                ? "it is in OpenCorp's home"
                : HISTORY.test(path.basename(real))
                  ? "it is a shell history"
                  : null
      if (why !== null) notes.push(`${p} is not bound: ${why}`)
      else if (!bound.includes(real)) bound.push(real)
      return why === null
    }
    const controlFolders: string[] = []
    /** Binds the folder of the ControlPath `socket`, to connect to, when it fits, else notes why. */
    const control = (socket: string) => {
      const folder = path.dirname(socket)
      const real = realPath(folder)
      if (within(real, ssh) || controlFolders.includes(real)) return
      const entry = lstat(real)
      const why = ours(real)
        ? "it is in OpenCorp's home"
        : entry === undefined
          ? "nothing is there"
          : !entry.isDirectory()
            ? "it is not a folder"
            : entry.uid !== uid()
              ? "it is not the user's"
              : (entry.mode & 0o777) !== 0o700
                ? "it is not 0700"
                : !onlySockets(real)
                  ? "it holds something other than sockets"
                  : null
      if (why !== null) return void notes.push(`the ControlPath folder ${folder} is not bound: ${why}`)
      denied.check(real, "the ControlPath folder")
      controlFolders.push(real)
      bound.push(real)
    }
    for (const file of init.sshFiles ?? []) {
      if (!path.isAbsolute(file.path)) {
        notes.push(`${file.path} is not bound: it is not an absolute path`)
        continue
      }
      if (file.kind === "control") {
        control(file.path)
        continue
      }
      const real = realPath(file.path)
      denied.check(real, `the ${file.kind} file`)
      const entry = lstat(file.path)
      if (within(real, ssh)) {
        if (file.kind === "identity" && entry?.isFile()) credentials.push(real)
        continue
      }
      if (entry === undefined || within(real, systemSsh)) continue
      if (!take(file.path, real, entry) || file.kind !== "identity") continue
      credentials.push(real)
      for (const partner of [`${real}.pub`, `${real}-cert.pub`]) {
        const found = lstat(partner)
        if (found === undefined) continue
        denied.check(partner, "the certificate file")
        take(partner, partner, found)
      }
    }

    let agent: string | null = null
    if (init.agentSocket) {
      const given = init.agentSocket
      if (!path.isAbsolute(given)) {
        notes.push(`the agent's socket ${given} is not bound: it is not an absolute path`)
      } else {
        const real = realPath(given)
        denied.check(real, "the agent's socket")
        // The office's own sockets are there.
        if (ours(real)) notes.push(`the agent's socket ${given} is not bound: it is in OpenCorp's home`)
        else if (lstat(real)?.isSocket()) agent = real
        else notes.push(`the agent's socket ${given} is not bound: it is not a socket`)
      }
    }
    let ticket: string | null = null
    let kcm: string | null = null
    if (init.kerberos) {
      const name = init.kerberos
      const file = name.startsWith("FILE:") ? name.slice("FILE:".length) : name
      if (!path.isAbsolute(file)) {
        notes.push(`the Kerberos cache ${name} is not bound: it names no file or socket by its absolute path`)
      } else {
        const real = realPath(file)
        denied.check(real, "the Kerberos cache")
        const entry = lstat(real)
        if (ours(real)) notes.push(`the Kerberos cache ${name} is not bound: it is in OpenCorp's home`)
        else if (entry === undefined) notes.push(`the Kerberos cache ${name} is not bound: nothing is there`)
        else if (entry.isSocket()) kcm = real
        else {
          writableFile(file, "the Kerberos ticket")
          ticket = real
          credentials.push(real)
        }
      }
    }
    if (init.ssh !== undefined) {
      const real = realPath(init.ssh)
      // The call runs ssh by the name it was given (the wrapper does), so a link there is bound as well as its target.
      const named = path.join(realPath(path.dirname(init.ssh)), path.basename(init.ssh))
      const programs = named === real ? [real] : [real, named]
      for (const p of programs) {
        denied.check(p, "ssh")
        if (ours(p)) throw new UnsafeProfile(`the SSH-only sandbox would expose OpenCorp's files through ssh ${p}`)
      }
      const system = (process.platform === "darwin" ? SYSTEM_SUBPATHS : SYSTEM_DIRS).map((dir) => realPath(dir))
      const mounted = (p: string) => system.some((dir) => within(p, dir)) || within(p, tmpdir) || bound.includes(p)
      if (!lstat(real)?.isFile()) notes.push(`ssh ${init.ssh} is not bound: it is not a regular file`)
      else for (const p of programs) if (!mounted(p)) bound.push(p)
    }
    const sshOver: [string, string][] = []
    if (init.wrapper !== undefined && init.ssh !== undefined && process.platform === "linux") {
      const wrapper = realPath(init.wrapper)
      // In hq/<name>/ssh, which the call can't write; a link there would point it elsewhere.
      if (!within(wrapper, hqSsh) || !lstat(wrapper)?.isFile()) {
        throw new UnsafeProfile(`the SSH-only sandbox's ssh wrapper ${init.wrapper} is not a regular file in ${hqSsh}`)
      }
      const real = realPath(init.ssh)
      const given = path.join(realPath(path.dirname(init.ssh)), path.basename(init.ssh))
      const found = SSH_FOLDERS.map((dir) => path.join(dir, "ssh")).filter((p) => lstat(p) !== undefined)
      const targets = [real, given, ...found.map((p) => realPath(p)), ...(init.wrapperOver ?? []).map((p) => realPath(p))]
      // The sealed copy takes its place once the checks below pass, before anything is created.
      sshOver.push([real, REAL_SSH])
      for (const target of new Set(targets)) if (lstat(target)?.isFile()) sshOver.push([wrapper, target])
    }
    const extras = (init.readOnly ?? []).map((p) => realPath(p))
    for (const p of extras) denied.check(p, "the extra path")
    const readWrite = (init.readWrite ?? []).map((p) => realPath(p))
    for (const p of readWrite) denied.check(p, "the test folder")
    // Mounted whole, so a hard link to a credential anywhere in them would be readable.
    denied.scan(ssh)
    denied.scan(hqSsh)
    for (const p of readWrite) denied.scan(p)

    // ssh makes ~/.ssh 0700 the first time it writes there.
    if (!fs.existsSync(ssh)) fs.mkdirSync(ssh, { mode: 0o700 })
    createPrivate(knownHosts)
    createPrivate(status)
    // As made, or as found if another process made them first.
    writableFile(knownHosts, "known_hosts")
    writableFile(status, "the status file")
    if (folder === undefined) fs.mkdirSync(controlDir, { mode: 0o700 })
    if (sshOver.length > 0) {
      const real = sshOver[0]![0]
      if (isBinary(real)) sshOver[0] = [sealedCopy(path.join(hqSsh, "sealed"), real), REAL_SSH]
      else notes.push(`ssh ${real} runs unsealed: it is no binary, so it can't run where it can't be read`)
    }
    const starts = [
      { file: SYSTEM_SSH_CONFIG, base: systemSsh },
      { file: path.join(ssh, "config"), base: ssh },
    ]

    this.home = home
    this.homes = [...new Set([init.home, home])]
    this.tmpdir = tmpdir
    this.controlDir = controlDir
    this.readOnly = [ssh, ...bound, hqSsh, ...extras]
    this.writable = [knownHosts, status, ...(ticket === null ? [] : [ticket])]
    this.readWrite = readWrite
    this.sshOver = sshOver
    this.sockets = [agent, kcm].filter((p) => p !== null)
    this.socketFolders = [ssh, ...controlFolders]
    this.agentSocket = agent
    this.ccache = ticket === null ? null : `FILE:${ticket}`
    this.systemConfig =
      process.platform === "linux" ? copyConfigs(path.join(hqSsh, "system"), includedConfigs(starts, home, uid())) : []
    this.credentials = credentials
    this.notes = notes
  }
}

/** A shell's history file: bash's, zsh's, fish's, sh's, less's and the like. */
const HISTORY = /(hist(ory)?|hst)$/i

/** The paths an SSH-only call must never reach: hq and the home as wholes, and the stores of the model's key or
 *  sign-in (hq's and the office's, and the files an older OpenCorp kept hq's in), these also by inode, so a hard link
 *  to one of their files is caught. */
class Denied {
  readonly #wholes: [string, string][]
  readonly #secrets: [string, string][]
  readonly #inodes = new Map<string, string>()

  constructor(home: string, hq: string, office: string) {
    this.#wholes = [
      ["hq", hq],
      ["the home", home],
    ]
    this.#secrets = [
      ["hq's connections", realPath(path.join(hq, "connections"))],
      ["hq/provider.json", realPath(path.join(hq, "provider.json"))],
      ["hq/auth.json", realPath(path.join(hq, "auth.json"))],
      ["the connections", realPath(path.join(office, "office", "connections"))],
    ]
    for (const [name, p] of this.#secrets) for (const file of regularFiles(p)) this.#inodes.set(inode(file)!, name)
  }

  /** Throws `UnsafeProfile` when `bind` (resolved), named `what`, is or holds hq or the home, is, holds or lies in
   *  a secret, or is a hard link to one of their files. */
  check(bind: string, what: string): void {
    const exposed =
      this.#wholes.find(([, p]) => within(p, bind))?.[0] ??
      this.#secrets.find(([, p]) => within(p, bind) || within(bind, p))?.[0] ??
      this.#inodes.get(inode(bind) ?? "")
    if (exposed !== undefined) {
      throw new UnsafeProfile(`the SSH-only sandbox would expose ${exposed} through ${what} ${bind}`)
    }
  }

  /** Throws `UnsafeProfile` when a file anywhere in `dir`, which is mounted whole, is a hard link to a secret's. */
  scan(dir: string): void {
    for (const file of regularFiles(dir)) {
      const name = this.#inodes.get(inode(file)!)
      if (name !== undefined) {
        throw new UnsafeProfile(`${file} is a hard link to ${name}; the SSH-only sandbox would expose it`)
      }
    }
  }
}

/** Whether every entry of the folder `dir` is a socket, links not followed: false past `MAX_SCANNED` entries, or when
 *  it can't be read. */
function onlySockets(dir: string): boolean {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return false
  }
  return names.length <= MAX_SCANNED && names.every((name) => lstat(path.join(dir, name))?.isSocket() === true)
}

/** The regular files at or under `p`, links not followed; throws `UnsafeProfile` past `MAX_SCANNED` entries. */
function regularFiles(p: string): string[] {
  const files: string[] = []
  const queue = [p]
  let seen = 0
  while (queue.length > 0) {
    const next = queue.pop()!
    if (++seen > MAX_SCANNED) throw new UnsafeProfile(`the SSH-only sandbox can't check ${p}: it holds too many files`)
    const entry = lstat(next)
    if (entry?.isFile()) files.push(next)
    else if (entry?.isDirectory()) {
      let names: string[] = []
      try {
        names = fs.readdirSync(next)
      } catch {}
      for (const name of names) queue.push(path.join(next, name))
    }
  }
  return files
}

/** `p`'s device and inode when it is a regular file, links not followed, or undefined. */
function inode(p: string): string | undefined {
  const entry = lstat(p)
  return entry?.isFile() ? `${entry.dev}:${entry.ino}` : undefined
}

/** `p`'s own stat (a link is not followed), or undefined when any lstat fails. */
function lstat(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p)
  } catch {
    return undefined
  }
}

/** Throws `UnsafeProfile` unless `p`, which a call writes, is missing or a plain file: no link, a regular file, the
 *  user's, with no other hard link. A link or a hard link would bind its target read-write. */
function writableFile(p: string, what: string): void {
  const entry = lstat(p)
  if (entry === undefined) return
  const why = entry.isSymbolicLink()
    ? "is a link"
    : !entry.isFile()
      ? "is not a regular file"
      : entry.uid !== uid()
        ? "is not the user's"
        : entry.nlink !== 1
          ? "has other hard links"
          : null
  if (why !== null) throw new UnsafeProfile(`the SSH-only sandbox binds ${what} ${p} read-write, but it ${why}`)
}

/** The absolute files `ssh -G -F <config> opencorp-hq` names under identityfile, certificatefile,
 *  userknownhostsfile, globalknownhostsfile and controlpath, with their kinds, each once. It runs in the SSH-only
 *  sandbox `policy`, one built without `sshFiles`, so a config's `Match exec` runs there, as under the shell's own ssh;
 *  `ssh` and `config` are the office's, and none of its arguments comes from the agent. ssh prints `~` and `%d`
 *  (the home) as written, so both become the policy's home; a relative path names no file the profile can know. An
 *  ssh that fails names nothing: it would fail the same way in the call. */
export async function sshFiles(policy: SshPolicy, ssh: string, config: string): Promise<SshFile[]> {
  const ran = await run(policy, [ssh, "-G", "-F", config, "--", UNKNOWN_HOST], { timeout: SSH_G_S })
  if (ran.exit !== 0) return []
  const files: SshFile[] = []
  for (const line of ran.stdout.toString("utf8").split("\n")) {
    const match = /^(\S+) (.+)$/.exec(line)
    if (match === null) continue
    const kind = KINDS[match[1]!.toLowerCase()]
    if (kind === undefined) continue
    // One identity, certificate or ControlPath per line; the known-hosts lists are space-separated on one.
    const values = kind === "known_hosts" ? match[2]!.split(" ") : [match[2]!]
    for (const value of values) {
      const file = value.replace(/^(~|%d)(?=\/|$)/, policy.home)
      if (path.isAbsolute(file) && !files.some((f) => f.path === file)) files.push({ kind, path: file })
    }
  }
  return files
}

/** The `ssh -G` keys that name files, and what ssh reads each as. */
const KINDS: Record<string, SshFileKind> = {
  identityfile: "identity",
  certificatefile: "certificate",
  userknownhostsfile: "known_hosts",
  globalknownhostsfile: "known_hosts",
  controlpath: "control",
}

/** The config files `starts` name and reach through their `Include` lines, as ssh reads them, each resolved, that
 *  `uid` doesn't own. A start's relative includes are relative to its `base` (`/etc/ssh` for the system's config,
 *  `~/.ssh` for the user's), `~` is `home`, and a glob may only be in a path's last part. A file that can't be read
 *  is left out, as ssh skips it. */
export function includedConfigs(
  starts: readonly { file: string; base: string }[],
  home: string,
  uid: number,
): string[] {
  const queue = starts.map((start) => ({ ...start, depth: 0 }))
  const seen = new Set<string>()
  const found: string[] = []
  while (queue.length > 0 && seen.size < MAX_CONFIGS) {
    const { file, base, depth } = queue.shift()!
    const real = realPath(file)
    if (seen.has(real)) continue
    seen.add(real)
    let text: string
    let owner: number
    try {
      text = fs.readFileSync(real, "utf8")
      owner = fs.statSync(real).uid
    } catch {
      continue
    }
    if (owner !== uid) found.push(real)
    if (depth >= MAX_INCLUDE_DEPTH) continue
    for (const line of text.split("\n")) {
      const include = /^\s*include(?:\s*=\s*|\s+)(.*)$/i.exec(line)
      if (include === null) continue
      for (const word of include[1]!.matchAll(/"([^"]*)"|(\S+)/g)) {
        const arg = word[1] ?? word[2]!
        if (arg.startsWith("#")) break
        const expanded = arg.replace(/^~(?=\/|$)/, home)
        const pattern = path.isAbsolute(expanded) ? expanded : path.join(base, expanded)
        for (const match of glob(pattern)) queue.push({ file: match, base, depth: depth + 1 })
      }
    }
  }
  return found
}

/** The files `pattern` names: itself without a wildcard, else the entries of its folder its last part matches
 *  (`*` and `?`; a leading dot only by a dot), sorted as glob(3) sorts them. */
function glob(pattern: string): string[] {
  const dir = path.dirname(pattern)
  const last = path.basename(pattern)
  if (!/[*?]/.test(last)) return [pattern]
  if (/[*?]/.test(dir)) return []
  const regex = new RegExp(
    "^" + last.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*").replaceAll("?", "[^/]") + "$",
  )
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  return names
    .filter((name) => regex.test(name) && (!name.startsWith(".") || last.startsWith(".")))
    .sort()
    .map((name) => path.join(dir, name))
}

/** Writes a copy of each of `files` (0600) into `dir`, made 0700 when missing, each replacing the last one in
 *  one rename, and returns `[copy, file]` for each copied. A file that can't be read is left out. Throws
 *  `UnsafeProfile` when `dir` is a link, not a folder, or not the user's. */
function copyConfigs(dir: string, files: readonly string[]): [string, string][] {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 })
  const st = fs.lstatSync(dir)
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== uid()) {
    throw new UnsafeProfile(`the SSH-only sandbox's copies of the system's ssh config can't go in ${dir}`)
  }
  const copies: [string, string][] = []
  for (const file of files) {
    let data: Buffer
    try {
      data = fs.readFileSync(file)
    } catch {
      continue
    }
    const copy = path.join(dir, encodeURIComponent(file))
    const temp = `${copy}.${process.pid}.tmp`
    fs.rmSync(temp, { force: true })
    fs.writeFileSync(temp, data, { mode: 0o600, flag: "wx" })
    fs.renameSync(temp, copy)
    copies.push([copy, file])
  }
  return copies
}

/** This process's user id. */
function uid(): number {
  return process.getuid!()
}

/** Creates an empty file at `p` (0600) unless something is there, so a bind has a source. */
function createPrivate(p: string): void {
  try {
    fs.writeFileSync(p, "", { mode: 0o600, flag: "wx" })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
}
