/** An employee's terminal: the pipes shell a main chat's commands run in, in its workspace's sandbox. Each shell is
 *  listed as the session's instrument, which the owner watches and stops, with its record in the session's
 *  `terminal/` folder (each command, who ran it, when, its yian call and its exit); every command goes through the
 *  office's gate of the run whose tools were last built (its mode, rules, Auto's check and cards), and acts on what
 *  that gate decided for it. Why a command ran or was refused is in that run's log. A command may run as a background
 *  call (yian's), whose end reaches the run as its end note; one whose worker let it go and that ends with no call
 *  waiting tells the session's actor (`onUnattached`), and after an office restart a re-attach of its call answers
 *  from its shell's record (`recorded`). The owner's close of a shell tells the actor too (`onOwnerClose`), which
 *  records it in the run as the owner's own act. */
import fs from "node:fs"
import path from "node:path"
import { now } from "@opencorp/protocol"
import type { Mode, Permissions, Where } from "../../runtime/permissions/policy.ts"
import type { Instruments } from "../../runtime/sessions/instruments.ts"
import { shellInstrument } from "../../tools/terminal/instrument.ts"
import { InstrumentRecord, readRecord, type RecordedCommand, RecordError } from "../../tools/terminal/record.ts"
import { type CommandPlan, Terminal, type TerminalProfile, type TerminalShells } from "../../tools/terminal/terminal.ts"
import { newId } from "../../util/ids.ts"
import { checkFolder, makePrivateFolder } from "../../util/private_files.ts"

/** The base `where` the terminal reads a shell's over: none of it but its credentials (none) counts, since the
 *  terminal takes the profile, folder and writable paths from the shells' sandbox. Fixed, so a shell's start never
 *  reads back through the session's actor, whose own `where` is the terminal's. */
const BASE: Where = { profile: "workspace", cwd: null, writable: [] }

/** The command yian call `callId` ran in one of the terminal records in `folder`'s `terminal/`, and its shell's name;
 *  null when none ran it, and undefined when no record that can be read holds it but one there can't be read. */
export function recordedCommand(
  folder: string,
  callId: string,
): { readonly shell: string; readonly command: RecordedCommand } | null | undefined {
  const dir = path.join(folder, "terminal")
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch (error) {
    // No folder: the session has had no shell.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined
  }
  let unread = false
  for (const name of names) {
    let file: ReturnType<typeof readRecord> = null
    try {
      file = readRecord(path.join(dir, name))
    } catch (error) {
      if (!(error instanceof RecordError)) throw error
    }
    if (file === null) unread = true
    const command = file?.commands.find((c) => c.call === callId)
    if (file !== null && command !== undefined) return { shell: file.name, command }
  }
  return unread ? undefined : null
}

/** What an employee's terminal is made from; the agent sets none of it. */
export interface EmployeeTerminalOptions {
  /** The workspace's pipes (`WorkspaceTools.pipes`). */
  readonly shells: Extract<TerminalShells, { kind: "pipes" }>
  readonly sessionId: string
  /** The employee: who drives the shells. */
  readonly person: string
  /** The session's folder; the shells' records go to its `terminal/<shell id>/`. */
  readonly folder: string
  /** The office's live instruments, where each shell is listed. */
  readonly instruments: Pick<Instruments, "add" | "updated" | "output" | "remove">
  /** The session's mode, as stored now: what a reply reads before any run's permissions are bound. */
  mode(): Mode
}

/** A shell a person closed from their client: its id and name, and who closed it. */
export type ClosedShell = { readonly id: string; readonly name: string; readonly by: string }

/** A main chat's terminal, as its harness binds it (see the module). */
export class EmployeeTerminal {
  readonly #terminal: Terminal
  readonly #o: EmployeeTerminalOptions
  /** The shells listed now, by id. */
  readonly #listed = new Set<string>()
  /** The permissions of the run whose tools were last built: they gate the agent's commands. */
  #permissions: Permissions | null = null
  /** Who hears of a command that ended while no call waited on it: the session's actor. */
  #onUnattached: (() => void) | null = null
  /** Who hears of the owner's close of a shell: the session's actor. */
  #onOwnerClose: ((shell: ClosedShell) => void) | null = null

  constructor(o: EmployeeTerminalOptions) {
    this.#o = o
    this.#terminal = new Terminal({
      shells: o.shells,
      driver: o.person,
      permissions: this.#forwarded(),
      shellHost: (name, profile) => this.#shellHost(name, profile),
      background: true,
      recorded: (callId) => recordedCommand(o.folder, callId),
      unattached: () => this.#onUnattached?.(),
    })
  }

  /** Gives `listener` (the session's actor) each end of a command whose background call its worker let go, so the run
   *  moves on and takes it; it replaces any listener before it. */
  onUnattached(listener: () => void): void {
    this.#onUnattached = listener
  }

  /** Gives `listener` (the session's actor) each shell a person closed from their client (`ownerClose`), once; it
   *  replaces any listener before it. */
  onOwnerClose(listener: (shell: ClosedShell) => void): void {
    this.#onOwnerClose = listener
  }

  /** Whether yian call `callId` is a `run` this terminal ran, or one its records say an earlier office ran: its
   *  re-attach only takes up that command. Null when a record can't be read, so it can't tell (`Terminal.ran`). */
  ran(callId: string): boolean | null {
    return this.#terminal.ran(callId)
  }

  /** The model-facing tools: the `terminal` group. */
  tools(): ReturnType<Terminal["tools"]> {
    return this.#terminal.tools()
  }

  /** Binds the permissions of the run whose tools are being built: they gate its commands from now. */
  bind(permissions: Permissions): void {
    this.#permissions = permissions
  }

  /** What the office's gate decides for the terminal's tool `tool` with `args`, read from its shells now
   *  (`Terminal.plan`). */
  plan(tool: string, args: Record<string, unknown>): CommandPlan {
    return this.#terminal.plan(tool, args)
  }

  /** Where a new shell's commands run, as the gate reads it: what the approvals decide a held card again by. */
  where(): Where {
    return this.#terminal.where()
  }

  /** Cuts off the agent's calls now (`Terminal.interruptWaits`): the commands they waited on stop. */
  interruptWaits(): void {
    this.#terminal.interruptWaits()
  }

  /** The run of background call `callId` ended or was replaced: stops its command when its worker let it go
   *  (`Terminal.stopDetached`). */
  stopDetached(callId: string): void {
    this.#terminal.stopDetached(callId)
  }

  /** Ends every shell and its record, removes each listing, then releases what the pipes hold (a host list's route
   *  to the office proxy). Idempotent: a session's end, its stop and the office's stop may each close it. */
  async close(): Promise<void> {
    try {
      await this.#terminal.close()
    } finally {
      for (const id of [...this.#listed]) this.#o.instruments.remove(this.#o.sessionId, id)
      this.#listed.clear()
      await this.#o.shells.release()
    }
  }

  /** The shells, as the terminal lists them. */
  shells(): ReturnType<Terminal["shells"]> {
    return this.#terminal.shells()
  }

  /** The session's permissions, forwarded to the bound run's, but for `where`: the fixed base. */
  #forwarded(): Permissions {
    const bound = () => this.#permissions
    return {
      mode: () => bound()?.mode() ?? this.#o.mode(),
      rules: () => bound()?.rules() ?? [],
      where: () => ({ ...BASE }),
      // The run's gate decides each command before it starts; with no run bound, nothing was decided.
      decided: (callId: string | undefined) => bound()?.decided(callId) ?? null,
    }
  }

  /** A new shell's record in `<folder>/terminal/<id>/`, and its listing as the session's instrument. */
  #shellHost(name: string, profile: TerminalProfile) {
    const { folder, sessionId, person, instruments } = this.#o
    const records = path.join(folder, "terminal")
    for (const dir of [folder, records]) {
      makePrivateFolder(dir)
      checkFolder(dir, "folder")
    }
    const id = newId()
    const record = new InstrumentRecord(path.join(records, id), {
      id, name, kind: "terminal", profile, driver: person, started: now(),
    })
    const terminal = this.#terminal
    const shell = () => terminal.shell(id)
    const close = async (by: string) => {
      if (await terminal.ownerClose(id, by)) this.#onOwnerClose?.({ id, name, by })
    }
    const listing = shellInstrument({ sessionId, id, name, driver: person, profile, interactive: false, shell, close })
    instruments.add(sessionId, listing)
    this.#listed.add(id)
    return {
      id,
      record,
      changed: () => instruments.updated(sessionId, id),
      output: (chunk: Uint8Array) => instruments.output(sessionId, id, chunk),
    }
  }
}
