#!/usr/bin/env bun
// Draws a capture.py file as a PNG of its last screen and, with --video, an MP4. office.sh runs it.
//   bun render.mjs <checkout> <capture.jsonl> <out without extension> <title> <version> [--video]
// <checkout> is an OpenCorp checkout: its Playwright draws the frames. ffmpeg, on PATH, joins them.
// A screen that stays the same for longer than MAX_STILL is shortened to it. The clock in the title bar keeps the
// real time, so a viewer sees each cut. The owner's home folder is drawn as ~, since pull requests can be public.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"

const MAX_STILL = 3
const LAST_HOLD = 3
const [checkout, capture, out, title, version, video] = process.argv.slice(2)
const { chromium } = createRequire(path.join(checkout, "packages/app/package.json"))("@playwright/test")

const BASE = ["#1d1f21", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#c8ccd4",
  "#6b7280", "#ff7b86", "#b5e890", "#ffd68a", "#7cc4ff", "#e09af5", "#79dbe6", "#ffffff"]
const color = (n) => {
  if (n < 16) return BASE[n]
  if (n > 231) return `rgb(${Array(3).fill((n - 232) * 10 + 8)})`
  const level = (v) => (v === 0 ? 0 : v * 40 + 55)
  return `rgb(${[Math.floor((n - 16) / 36), Math.floor((n - 16) / 6) % 6, (n - 16) % 6].map(level)})`
}
const escape = (text) => text.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c])

/** The pane's text as HTML, its SGR codes as styles. */
function html(screen) {
  let s = {}
  let result = ""
  for (const part of screen.split(/(\x1b\[[\d;:]*m)/)) {
    const codes = /^\x1b\[([\d;:]*)m$/.exec(part)
    if (codes === null) {
      const text = part.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b[()][A-Z0-9]|[\x0e\x0f]/g, "")
      if (text === "") continue
      const [fg, bg] = s.inverse ? [s.bg ?? "#0a0a0a", s.fg ?? "#d7dae0"] : [s.fg, s.bg]
      const style = [fg && `color:${fg}`, bg && `background:${bg}`, s.bold && "font-weight:bold", s.dim && "opacity:.6",
        s.italic && "font-style:italic", s.underline && "text-decoration:underline"].filter(Boolean).join(";")
      // A span is one line's box, so a line break goes between spans.
      result += text.split("\n").map((line) => line && `<span style="${style}">${escape(line)}</span>`).join("\n")
      continue
    }
    const n = codes[1].split(/[;:]/).map(Number)
    for (let i = 0; i < n.length; i++) {
      const c = n[i]
      if (c === 0) s = {}
      else if (c === 1) s.bold = true
      else if (c === 2) s.dim = true
      else if (c === 3) s.italic = true
      else if (c === 4) s.underline = true
      else if (c === 7) s.inverse = true
      else if (c === 22) s.bold = s.dim = false
      else if (c === 23) s.italic = false
      else if (c === 24) s.underline = false
      else if (c === 27) s.inverse = false
      else if (c === 39) delete s.fg
      else if (c === 49) delete s.bg
      else if (c === 38 || c === 48) {
        const key = c === 38 ? "fg" : "bg"
        if (n[i + 1] === 5) [s[key], i] = [color(n[i + 2]), i + 2]
        else if (n[i + 1] === 2) [s[key], i] = [`rgb(${n.slice(i + 2, i + 5)})`, i + 4]
      } else if (c >= 30 && c <= 37) s.fg = color(c - 30)
      else if (c >= 40 && c <= 47) s.bg = color(c - 40)
      else if (c >= 90 && c <= 97) s.fg = color(c - 82)
      else if (c >= 100 && c <= 107) s.bg = color(c - 92)
    }
  }
  return result
}

/** `screen` with the home folder as ~, padded so that what follows on the line stays in its column. */
const hideHome = (screen) =>
  screen.replace(new RegExp(`${RegExp.escape(os.homedir())}([\\w./-]*)`, "g"), (all, rest) => `~${rest}`.padEnd(all.length))

const frames = fs.readFileSync(capture, "utf8").trim().split("\n").map((line) => JSON.parse(line))
if (frames.length === 0) throw new Error(`${capture} has no screens`)
const clock = (t) => `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(Math.floor(t % 60)).padStart(2, "0")}`
const rows = Math.max(...frames.map((frame) => frame.screen.replace(/\n$/, "").split("\n").length))
const columns = 120 // the width office.sh opens the TUI at
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 }, deviceScaleFactor: 1.5 })
await page.setContent(`<style>
  body { margin: 0; background: #0a0a0a; }
  #frame { display: inline-block; background: #0a0a0a; }
  header { display: flex; gap: 24px; padding: 10px 16px; background: #23272f; color: #fff; font: 600 15px system-ui; }
  header span:nth-child(2) { color: #9aa4b2; font-weight: 400; margin-left: auto; }
  pre { margin: 0; padding: 10px 16px; color: #d7dae0; font: 13px/16px Menlo, monospace; font-variant-ligatures: none;
    width: ${columns}ch; height: ${rows * 16}px; overflow: hidden; }
  pre span { display: inline-block; height: 16px; vertical-align: top; }
</style><div id="frame"><header><span></span><span></span><span></span></header><pre></pre></div>`)
const box = page.locator("#frame")
const draw = async (frame, file) => {
  await page.evaluate(([text, name, code, at]) => {
    document.querySelector("pre").innerHTML = text
    const spans = document.querySelectorAll("header span")
    ;[spans[0].textContent, spans[1].textContent, spans[2].textContent] = [name, code, at]
  }, [html(hideHome(frame.screen.replace(/\n$/, ""))), title, version, video ? clock(frame.t) : ""])
  const cut = await page.evaluate(() => {
    const pre = document.querySelector("pre")
    const inside = pre.getBoundingClientRect()
    return [...pre.querySelectorAll("span")].filter((span) => {
      const at = span.getBoundingClientRect()
      return span.textContent.trim() !== "" && (at.right > inside.right + 1 || at.bottom > inside.bottom + 1)
    }).length
  })
  if (cut > 0) throw new Error(`${cut} pieces of text fall outside the picture at ${frame.t} s of ${capture}`)
  await box.screenshot({ path: file })
}
await draw(frames.at(-1), `${out}.png`)
if (video === "--video") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "render-"))
  let list = ""
  for (const [i, frame] of frames.entries()) {
    const still = i + 1 < frames.length ? Math.min(frames[i + 1].t - frame.t, MAX_STILL) : LAST_HOLD
    await draw(frame, path.join(tmp, `${i}.png`))
    list += `file '${i}.png'\nduration ${Math.max(still, 0.04).toFixed(3)}\n`
  }
  fs.writeFileSync(path.join(tmp, "list.txt"), `${list}file '${frames.length - 1}.png'\n`)
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "concat", "-i", path.join(tmp, "list.txt"),
    "-vf", "fps=15,pad=ceil(iw/2)*2:ceil(ih/2)*2", "-c:v", "libx264", "-crf", "24", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", `${out}.mp4`], { stdio: "inherit" })
  fs.rmSync(tmp, { recursive: true })
}
await browser.close()
