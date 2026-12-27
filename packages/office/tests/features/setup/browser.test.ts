/** `opencorp browser install`: the package fetched and checked, Playwright's installer run for the build, and what is
 *  said when either fails. Nothing here reaches the network: the package is a tarball the test makes. */
import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  BrowserInstallError,
  type InstallOptions,
  installBrowser,
  missingLibraries,
} from "../../../src/features/setup/browser.ts"
import { PLAYWRIGHT_VERSION, browserInstall } from "../../../src/runtime/sandbox/browser.ts"
import { tempDir } from "../../helpers.ts"

/** A `playwright-core` tarball as npm serves one (`package/…`), of `version`, naming build `1217`; and its hash. */
function tarball(version = PLAYWRIGHT_VERSION): { bytes: Uint8Array; integrity: string } {
  const dir = tempDir()
  const pkg = path.join(dir, "package")
  fs.mkdirSync(pkg)
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "playwright-core", version }))
  const browsers = [{ name: "chromium-headless-shell", revision: "1217" }]
  fs.writeFileSync(path.join(pkg, "browsers.json"), JSON.stringify({ browsers }))
  fs.writeFileSync(path.join(pkg, "cli.js"), "")
  const file = path.join(dir, "pw.tgz")
  execFileSync("/usr/bin/tar", ["-czf", file, "-C", dir, "package"])
  const bytes = fs.readFileSync(file)
  return { bytes, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` }
}

/** The options of an install into a fresh root on an arm64 Mac, with the package `pkg` served and an installer that
 *  lays the build out as Playwright does; `said` and `ran` collect what it printed and ran. */
function setup(pkg = tarball(), given: Partial<InstallOptions> = {}) {
  const root = path.join(fs.realpathSync(tempDir()), "browser")
  const said: string[] = []
  const ran: { argv: readonly string[]; env: Record<string, string> }[] = []
  const fetched: string[] = []
  const options: InstallOptions = {
    root,
    runtime: "/opt/office/opencorp",
    platform: "darwin",
    arch: "arm64",
    environ: {},
    integrity: pkg.integrity,
    fetch: async (url) => {
      fetched.push(url)
      return pkg.bytes
    },
    run: async (argv, { env }) => {
      ran.push({ argv, env })
      // What Bun leaves in the home it is given.
      fs.mkdirSync(path.join(env.HOME!, "Library"))
      const build = path.join(env.PLAYWRIGHT_BROWSERS_PATH!, "chromium_headless_shell-1217", "chrome-headless-shell-mac-arm64")
      fs.mkdirSync(build, { recursive: true })
      fs.writeFileSync(path.join(build, "chrome-headless-shell"), "")
      return { code: 0, stdout: "", stderr: "" }
    },
    say: (line) => void said.push(line),
    ...given,
  }
  return { root, said, ran, fetched, options }
}

test("an install fetches the pinned package, runs Playwright's installer on the office's Bun, and is then found", async () => {
  const s = setup()
  await installBrowser(s.options)
  expect(s.fetched).toEqual([
    `https://registry.npmjs.org/playwright-core/-/playwright-core-${PLAYWRIGHT_VERSION}.tgz`,
  ])
  const pw = path.join(s.root, "node_modules", "playwright-core")
  expect(s.ran).toHaveLength(1)
  expect(s.ran[0]!.argv).toEqual([
    "/opt/office/opencorp",
    "--no-install",
    "--no-env-file",
    "--config=/dev/null",
    path.join(pw, "cli.js"),
    "install",
    "chromium-headless-shell",
  ])
  expect(s.ran[0]!.env).toEqual({
    PATH: "/usr/bin:/bin",
    HOME: path.join(s.root, `home.${process.pid}`),
    PLAYWRIGHT_BROWSERS_PATH: path.join(s.root, "builds"),
    BUN_BE_BUN: "1",
  })
  expect(browserInstall(s.root, "arm64", "darwin")).toEqual({ playwright: pw, builds: path.join(s.root, "builds") })
  expect(fs.statSync(s.root).mode & 0o777).toBe(0o700)
  // Nothing of the download is left.
  expect(fs.readdirSync(s.root).sort()).toEqual(["builds", "node_modules"])
  expect(fs.readdirSync(path.join(s.root, "node_modules"))).toEqual(["playwright-core"])
  expect(s.said.join("\n")).toContain("about 100 MB")
  expect(s.said.at(-1)).toBe(`The office's browser is installed in ${s.root}.`)
})

test("an installed browser is left alone", async () => {
  const s = setup()
  await installBrowser(s.options)
  const again = setup(undefined, { root: s.root })
  await installBrowser(again.options)
  expect(again.fetched).toEqual([])
  expect(again.ran).toEqual([])
  expect(again.said).toEqual([`The office's browser is already installed in ${s.root}.`])
})

test("a package of another version is replaced, and the build fetched again", async () => {
  const old = setup(tarball("1.0.0"))
  await expect(installBrowser(old.options)).rejects.toThrow(BrowserInstallError)
  const s = setup(undefined, { root: old.root })
  await installBrowser(s.options)
  expect(browserInstall(old.root, "arm64", "darwin")).not.toBeNull()
})

test("a package whose hash isn't the pinned one is refused before anything is unpacked", async () => {
  const s = setup(tarball(), { integrity: "sha512-AAAA" })
  await expect(installBrowser(s.options)).rejects.toThrow(
    "the playwright-core package downloaded isn't the one this office expects (its hash differs)",
  )
  expect(s.ran).toEqual([])
  expect(fs.existsSync(path.join(s.root, "node_modules"))).toBe(false)
})

test("a download that fails says so and leaves nothing", async () => {
  const s = setup(undefined, {
    fetch: async () => {
      throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org")
    },
  })
  await expect(installBrowser(s.options)).rejects.toThrow(
    "couldn't download playwright-core: getaddrinfo ENOTFOUND registry.npmjs.org",
  )
  expect(fs.readdirSync(s.root)).toEqual([])
})

test("an installer that fails gives its last lines", async () => {
  const s = setup(undefined, {
    run: async () => ({ code: 1, stdout: "", stderr: "Downloading…\nError: connect ETIMEDOUT\n" }),
  })
  await expect(installBrowser(s.options)).rejects.toThrow(
    "Playwright's installer failed (exit 1): Downloading… | Error: connect ETIMEDOUT",
  )
})

test("the installer gets the environment's proxy settings, and nothing else of it", async () => {
  const environ = { HTTPS_PROXY: "http://proxy.test:3128", NO_PROXY: "localhost", SECRET_TOKEN: "x", HOME: "/Users/o" }
  const s = setup(undefined, { environ })
  await installBrowser(s.options)
  expect(s.ran[0]!.env.HTTPS_PROXY).toBe("http://proxy.test:3128")
  expect(s.ran[0]!.env.NO_PROXY).toBe("localhost")
  expect(Object.keys(s.ran[0]!.env)).not.toContain("SECRET_TOKEN")
  expect(s.ran[0]!.env.HOME).toBe(path.join(s.root, `home.${process.pid}`))
})

test("off macOS and Linux nothing is installed", async () => {
  const s = setup(undefined, { platform: "win32" })
  await expect(installBrowser(s.options)).rejects.toThrow("the office's browser works on macOS and Linux only")
  expect(s.fetched).toEqual([])
  expect(fs.existsSync(s.root)).toBe(false)
})

/** `setup` for an x64 Linux machine that lacks the shared libraries `missing`; `checked` collects the programs asked
 *  about. */
function linuxSetup(missing: string[]) {
  const checked: string[] = []
  const s = setup(undefined, {
    platform: "linux",
    arch: "x64",
    run: async (_argv, { env }) => {
      const build = path.join(env.PLAYWRIGHT_BROWSERS_PATH!, "chromium_headless_shell-1217", "chrome-headless-shell-linux64")
      fs.mkdirSync(build, { recursive: true })
      fs.writeFileSync(path.join(build, "chrome-headless-shell"), "")
      return { code: 0, stdout: "", stderr: "" }
    },
    libraries: async (shell) => {
      checked.push(shell)
      return missing
    },
  })
  return { ...s, checked, missing }
}

test("on Linux an install lays out Linux's build, and checks Chromium finds its shared libraries", async () => {
  const s = linuxSetup([])
  await installBrowser(s.options)
  expect(browserInstall(s.root, "x64", "linux")).not.toBeNull()
  const shell = path.join(s.root, "builds", "chromium_headless_shell-1217", "chrome-headless-shell-linux64", "chrome-headless-shell")
  expect(s.checked).toEqual([shell])
  expect(s.said.at(-1)).toBe(`The office's browser is installed in ${s.root}.`)
})

test("on Linux an install whose Chromium lacks system libraries names them, and so does the next run", async () => {
  const s = linuxSetup(["libnss3.so", "libgbm.so.1"])
  const said =
    `the browser is in ${s.root}, but Chromium needs system libraries this machine lacks: libnss3.so, libgbm.so.1.`
    + " Install the packages that hold them, then run `opencorp browser install` again"
  await expect(installBrowser(s.options)).rejects.toThrow(new BrowserInstallError(said))
  // Installed, so nothing is fetched again: only the libraries are checked.
  await expect(installBrowser(s.options)).rejects.toThrow(said)
  expect(s.fetched).toHaveLength(1)
  // Once the owner has installed them.
  s.missing.length = 0
  await installBrowser(s.options)
  expect(s.said.at(-1)).toBe(`The office's browser is already installed in ${s.root}.`)
})

test("a program's missing libraries are the ones ldd finds none of", async () => {
  // A program that needs none, or no ldd at all (a Mac): nothing to name.
  expect(await missingLibraries("/bin/sh")).toEqual([])
})
