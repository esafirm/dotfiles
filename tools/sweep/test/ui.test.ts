// The screens, drawn in a headless terminal against a fake HOME.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

// HOME is read when sweep's modules load, so the fake one goes first
const here = new URL(".", import.meta.url).pathname
const home = mkdtempSync(`${tmpdir()}/sweep-ui.`)
execFileSync("sh", [`${here}fixture.sh`, home])
process.env["HOME"] = home
process.env["TMPDIR"] = `${home}/tmp/`
process.env["SWEEP_AGENT_TMP"] = `${home}/agent`
process.env["ANDROID_HOME"] = `${home}/sdk`
const { harness, until } = await import("./harness.ts")

test("optimize: pick, confirm, and hand commands to the terminal", async () => {
  const h = harness("optimize")
  let screen = h.screen()
  assert.match(screen, /▾ no password/)
  assert.match(screen, /● +Rebuild Launch Services/)
  assert.match(screen, /○ +Free inactive memory/)
  assert.match(screen, /3 picked/)
  h.app.press("enter")
  assert.match(h.screen(), /3 commands run on the terminal/)
  // the box opens on No: enter backs out, nothing runs
  h.app.press("enter")
  assert.doesNotMatch(h.screen(), /Run these\?/)
  assert.equal(h.state.stopped, false)
  // only Quick Look stays picked: space unpicks and moves down a row
  h.app.press("down")
  h.app.press("space")
  for (let i = 0; i < 4; i++) h.app.press("down")
  assert.match(h.screen(), /Flush DNS cache/)
  h.app.press("space")
  screen = h.screen()
  assert.match(screen, /1 picked/)
  h.app.press("enter")
  h.app.press("y")
  // the screen closes, so the commands get the terminal
  await until(() => h.state.stopped)
  const pending = h.ui.pending()
  assert.deepEqual(pending?.items.map((item) => item.label), ["Reset Quick Look"])
})

test("analyze: sizes folders, opens them, refuses protected paths", async () => {
  const h = harness("analyze", home)
  await until(() => !/sizing|reading/.test(h.screen()))
  const screen = h.screen()
  // biggest first: Documents holds the 11M build output
  assert.match(screen.split("\n")[4] ?? "", /11M .*Documents\//)
  h.app.press("d")
  assert.match(h.screen(), /Documents is protected/)
  h.app.press("enter")
  await until(() => h.screen().includes("~/Documents\n") || h.screen().includes("oss/"))
  assert.match(h.screen(), /oss\//)
  h.app.press("left")
  assert.match(h.screen(), /Documents\//)
})

test("uninstall: lists apps and their leftovers", async () => {
  const app = `${home}/Applications/Fixture.app/Contents`
  mkdirSync(app, { recursive: true })
  writeFileSync(`${app}/Info.plist`, '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.sweep.fixture</string></dict></plist>')
  mkdirSync(`${home}/Library/Application Support/Fixture`, { recursive: true })
  mkdirSync(`${home}/Library/Caches/dev.sweep.fixture`, { recursive: true })
  const h = harness("uninstall")
  await until(() => h.screen().includes("Fixture"), 180000)
  h.app.press("/")
  h.app.type("fixture")
  h.app.press("enter")
  h.app.press("enter")
  await until(() => !h.screen().includes("scanning"))
  const screen = h.screen()
  assert.match(screen, /Fixture\.app/)
  assert.match(screen, /~\/Library\/Application Support\/Fixture/)
  assert.match(screen, /~\/Library\/Caches\/dev\.sweep\.fixture/)
  h.app.press("escape")
  assert.match(h.screen(), /enter review leftovers/)
})

test("clean: streams the scan, then deletes the picks in place", async () => {
  const h = harness("clean")
  await until(() => h.screen().includes("run these yourself") && !h.screen().includes("scanning"), 120000)
  let screen = h.screen()
  assert.match(screen, /▾ gradle/)
  // the picks are exactly the fixture's stale items, nothing from the real machine
  assert.match(screen, /23M picked of 23M · 8 rows/)
  // unpick the npm cache, then clean the rest
  h.app.press("/")
  h.app.type("npm")
  h.app.press("enter")
  h.app.press("down")
  assert.match(h.screen(), /_cacache/)
  h.app.press("space")
  h.app.press("escape")
  assert.match(h.screen(), /21M picked/)
  h.app.press("enter")
  assert.match(h.screen(), /7 items, 21M, delete for good/)
  h.app.press("y")
  await until(() => h.screen().includes("✓ freed"))
  screen = h.screen()
  assert.match(screen, /✓ freed 21M/)
  assert.ok(!existsSync(`${home}/Library/Caches/foo`))
  assert.ok(existsSync(`${home}/.npm/_cacache/blob`), "the unpicked row stays")
  assert.ok(existsSync(`${home}/Library/Caches/fresh/blob`))
  assert.ok(h.ui.logs.some((line) => line.startsWith("clean: freed 21M")))
})

test("clean: kept rows go only after their own confirm", async () => {
  // a worktree with uncommitted work, and an installed runtime
  const repo = `${home}/src/repo`
  const wt = `${home}/.claude/worktrees/wip`
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" })
  git("-C", repo, "init", "-q")
  // sweep commits with the repo's identity
  git("-C", repo, "config", "user.name", "t")
  git("-C", repo, "config", "user.email", "t@t")
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "init")
  git("-C", repo, "worktree", "add", "-q", "-b", "wip", wt)
  writeFileSync(`${wt}/notes.txt`, "unsaved")
  writeFileSync(`${repo}/.git/info/exclude`, "local.properties\n")
  writeFileSync(`${wt}/local.properties`, "sdk.dir=x")
  mkdirSync(`${home}/.codex/packages`, { recursive: true })
  writeFileSync(`${home}/.codex/packages/blob`, Buffer.alloc(2 * 1024 * 1024))

  const h = harness("clean")
  await until(() => h.screen().includes("run these yourself") && !h.screen().includes("scanning"), 120000)
  const pick = (needle: string) => {
    h.app.press("/")
    h.app.type(needle)
    h.app.press("enter")
    h.app.press("down")
  }
  pick("wip")
  assert.match(h.screen(), /◌ .*wip +kept, 1 uncommitted changes/)
  h.app.press("space")
  let screen = h.screen()
  assert.match(screen, /Remove a kept row\?/)
  assert.match(screen, /its changes are committed to wip/)
  assert.match(screen, /git ignores these, so they are lost: local\.properties/)
  // the box opens on No, so enter alone backs out
  h.app.press("enter")
  assert.doesNotMatch(h.screen(), /Remove a kept row\?/)
  assert.match(h.screen(), /◌ .*wip +kept/)
  // ← moves to the yes button, enter takes it
  h.app.press("space")
  h.app.press("left")
  h.app.press("enter")
  assert.match(h.screen(), /● .*wip +forced, 1 uncommitted changes/)
  h.app.press("escape")

  pick("codex packages")
  h.app.press("space")
  assert.match(h.screen(), /codex has to download its runtime again/)
  h.app.press("y")
  // space on a forced row puts it back to kept
  h.app.press("space")
  assert.match(h.screen(), /◌ .*codex packages +kept, installed runtime/)
  h.app.press("escape")

  h.app.press("enter")
  assert.match(h.screen(), /1 of them kept rows you forced/)
  h.app.press("y")
  await until(() => h.screen().includes("✓ freed"))
  assert.ok(!existsSync(wt), "the forced worktree is gone")
  assert.ok(existsSync(`${home}/.codex/packages/blob`), "the unforced row stays")
  // the branch outlives its checkout, with the changes on it
  assert.equal(execFileSync("git", ["-C", repo, "show", "wip:notes.txt"], { encoding: "utf8" }), "unsaved")
})

test("clean: build cache splits by last use, recent ranges are kept but pickable", async () => {
  const bc = `${home}/.gradle/caches/build-cache-1`
  mkdirSync(bc, { recursive: true })
  writeFileSync(`${bc}/old`, Buffer.alloc(1024 * 1024))
  writeFileSync(`${bc}/fresh`, Buffer.alloc(2 * 1024 * 1024))
  execFileSync("touch", ["-t", "202501010000", `${bc}/old`])

  const h = harness("clean")
  await until(() => h.screen().includes("run these yourself") && !h.screen().includes("scanning"), 120000)
  h.app.press("/")
  h.app.type("build cache")
  h.app.press("enter")
  let screen = h.screen()
  assert.match(screen, /● .*build cache, unused 90d\+ +1 files, last used 1 Jan 2025/)
  assert.match(screen, /◌ .*build cache, used in the last 1d +kept, 1 files, last used/)
  // the header says what is free, and what the picks would leave
  assert.match(screen, /free of .* · .* after/)
  // newest range first, under the section header
  h.app.press("down")
  h.app.press("space")
  assert.match(h.screen(), /Gradle runs those tasks again/)
  h.app.press("y")
  assert.match(h.screen(), /● .*build cache, used in the last 1d +forced/)
  h.app.press("escape")
  h.app.press("enter")
  assert.match(h.screen(), /free space .* now, about .* after/)
  h.app.press("y")
  await until(() => h.screen().includes("✓ freed"))
  assert.ok(!existsSync(`${bc}/old`))
  assert.ok(!existsSync(`${bc}/fresh`))
})
