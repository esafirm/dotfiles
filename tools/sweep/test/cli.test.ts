// The plain output: --dry-run, --apply and option errors, against a fake HOME.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { after, test } from "node:test"

const here = new URL(".", import.meta.url).pathname
const main = `${here}../src/main.ts`

const homes: string[] = []
after(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })))

function fakeHome(): string {
  const home = mkdtempSync(`${tmpdir()}/sweep-home.`)
  homes.push(home)
  execFileSync("sh", [`${here}fixture.sh`, home])
  return home
}

function sweep(home: string, ...args: string[]) {
  const env = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: `${home}/tmp/`,
    SWEEP_AGENT_TMP: `${home}/agent`,
    SWEEP_BIG_SESSION_KB: "20480",
    ANDROID_HOME: `${home}/sdk`,
  }
  // SWEEP_BIN runs the same checks against the compiled binary
  const bin = process.env["SWEEP_BIN"]
  const argv = bin ? [bin, ...args] : ["node", main, ...args]
  return spawnSync(argv[0]!, argv.slice(1), { env, encoding: "utf8", timeout: 120000 })
}

test("dry run lists stale items and deletes nothing", () => {
  const home = fakeHome()
  const result = sweep(home, "--dry-run")
  assert.equal(result.status, 0, result.stderr)
  const out = result.stdout
  for (const label of ["foo", "user logs", "olditem", "gradle 7.0 cache", "gradle 7.0 distribution", "~/Documents/oss/proj/app/build", "npm cache"]) {
    assert.match(out, new RegExp(`\\s${label.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\s`), label)
  }
  // build output is listed once even though --root repeats a default root
  assert.equal(sweep(home, "--dry-run", "--root", `${home}/Documents/oss`).stdout.split("app/build").length - 1, 1)
  // fresh caches, Apple caches and the Gradle version a project uses stay
  assert.doesNotMatch(out, /fresh|com\.apple\.bar|gradle 8\.0/)
  assert.match(out, /nothing deleted/)
  assert.ok(existsSync(`${home}/Library/Caches/foo/blob`))
})

test("apply removes exactly what the dry run lists", () => {
  const home = fakeHome()
  const result = sweep(home, "--apply")
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /✓ +2M {2}foo/)
  assert.match(result.stdout, /freed 23M/)
  for (const gone of ["Library/Caches/foo", "Library/Logs/old.log", "tmp/apkSelect123", ".Trash/olditem", ".gradle/caches/7.0", ".gradle/wrapper/dists/gradle-7.0-bin", "Documents/oss/proj/app/build", ".npm/_cacache"]) {
    assert.ok(!existsSync(`${home}/${gone}`), gone)
  }
  for (const kept of ["Library/Caches/fresh/blob", "Library/Caches/com.apple.bar/blob", "tmp/keepme/blob", ".gradle/caches/8.0/blob", "Documents/oss/proj/gradle/wrapper/gradle-wrapper.properties"]) {
    assert.ok(existsSync(`${home}/${kept}`), kept)
  }
  assert.ok(existsSync(`${home}/.local/state/sweep/history.log`))
})

// a file of `mb` megabytes last touched `hours` ago, and its folders with it
function put(home: string, path: string, mb: number, hours: number) {
  const at = Date.now() / 1000 - hours * 3600
  const parts = path.split("/")
  mkdirSync(`${home}/${parts.slice(0, -1).join("/")}`, { recursive: true })
  writeFileSync(`${home}/${path}`, Buffer.alloc(mb * 1024 * 1024, 1))
  for (let i = parts.length; i > 0; i--) utimesSync(`${home}/${parts.slice(0, i).join("/")}`, at, at)
}

test("sessions: a day idle goes, 4 hours idle is kept, --sessions and --only pick exact ones", () => {
  const home = fakeHome()
  put(home, "agent/proj/aaaaaaaa-1/scratchpad/blob", 21, 6)
  put(home, "agent/proj/bbbbbbbb-2/scratchpad/blob", 21, 6)
  put(home, "agent/proj/cccccccc-3/scratchpad/blob", 12, 30)
  put(home, "agent/proj/dddddddd-4/scratchpad/blob", 21, 1)
  // idle scratch files, but the session itself was used an hour ago
  put(home, "agent/proj/eeeeeeee-5/scratchpad/blob", 21, 30)
  put(home, ".claude-work/projects/proj/eeeeeeee-5.jsonl", 0, 1)

  const dry = sweep(home, "--dry-run").stdout
  assert.match(dry, /21M {2}claude tmp proj aaaaaaaa +kept, 1 session, used in the last 24h/)
  assert.match(dry, /12M {2}claude tmp proj +1 sessions, idle 24h/)
  assert.doesNotMatch(dry, /dddddddd|eeeeeeee/)

  const result = sweep(home, "--apply", "--sessions=4", "--only", "aaaaaaaa")
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /freed 21M/)
  assert.ok(!existsSync(`${home}/agent/proj/aaaaaaaa-1`))
  for (const kept of ["agent/proj/bbbbbbbb-2", "agent/proj/cccccccc-3", "agent/proj/dddddddd-4", "agent/proj/eeeeeeee-5", "Library/Caches/foo/blob"]) {
    assert.ok(existsSync(`${home}/${kept}`), kept)
  }
  assert.match(sweep(home, "--apply", "--only", "nope").stdout, /no removable row matches --only/)
})

test("web builds go, build folders with a login or tracked files stay", () => {
  const home = fakeHome()
  const old = 24 * 60
  put(home, "Documents/nolambda/site/.next/blob", 11, old)
  put(home, "Documents/nolambda/fresh/.next/blob", 11, 1)
  put(home, "Documents/nolambda/shop/build/blob", 11, old)
  put(home, "Documents/nolambda/shop/build/telegram.session", 0, old)
  put(home, "Documents/nolambda/tracked/build/blob", 11, old)
  const repo = `${home}/Documents/nolambda/tracked`
  execFileSync("git", ["-C", repo, "init", "-q"])
  execFileSync("git", ["-C", repo, "add", "build"])

  const out = sweep(home, "--dry-run", "--builds").stdout
  assert.match(out, /~\/Documents\/nolambda\/fresh\/\.next +web build output/)
  assert.equal(sweep(home, "--apply").status, 0)
  assert.ok(!existsSync(`${home}/Documents/nolambda/site/.next`))
  for (const kept of ["fresh/.next/blob", "shop/build/telegram.session", "shop/build/blob", "tracked/build/blob"]) {
    assert.ok(existsSync(`${home}/Documents/nolambda/${kept}`), kept)
  }
  assert.match(sweep(home, "--dry-run").stdout, /shop\/build +kept, holds telegram\.session, check by hand/)
})

test("rust targets and gradle transforms go, --kept needs --only and takes only its rows", () => {
  const home = fakeHome()
  const old = 24 * 60
  put(home, "Documents/nolambda/mono/apps/gen/src-tauri/target/debug/blob", 11, old)
  put(home, "Documents/nolambda/mono/apps/gen/src-tauri/target/CACHEDIR.TAG", 0, old)
  put(home, "Documents/nolambda/other/target/blob", 11, old)
  put(home, ".gradle/caches/8.0/transforms/a/blob", 11, 1)
  put(home, ".cache/hyperframes/history/p/blob", 2, old)
  writeFileSync(`${home}/.cache/hyperframes/history/p/project.json`, JSON.stringify({ dir: `${home}/Documents/oss/proj` }))
  put(home, ".cache/hyperframes/history/gone/blob", 2, old)
  writeFileSync(`${home}/.cache/hyperframes/history/gone/project.json`, JSON.stringify({ dir: "/Volumes/gone/deleted-video" }))
  put(home, ".cache/hyperframes/history/big/blob", 21, old)
  writeFileSync(`${home}/.cache/hyperframes/history/big/project.json`, JSON.stringify({ dir: "/Volumes/gone/film/sticker" }))
  put(home, ".codex/packages/blob", 2, old)

  const dry = sweep(home, "--dry-run").stdout
  assert.match(dry, /src-tauri\/target +cargo build output/)
  assert.doesNotMatch(dry, /other\/target/)
  assert.match(dry, /gradle 8\.0 transforms +kept, used in the last 14d, sweep --builds/)
  assert.equal(sweep(home, "--apply", "--kept").status, 1)

  // without --kept a kept row stays even when --only names it
  sweep(home, "--apply", "--only", "hyperframes history")
  assert.ok(existsSync(`${home}/.cache/hyperframes/history/p/blob`))
  sweep(home, "--apply", "--kept", "--only", "hyperframes history")
  assert.ok(!existsSync(`${home}/.cache/hyperframes/history/p`))
  // the project is gone, so its history may be the only copy
  assert.ok(existsSync(`${home}/.cache/hyperframes/history/gone/blob`))
  sweep(home, "--apply", "--kept", "--only", "hyperframes project film/sticker")
  assert.ok(!existsSync(`${home}/.cache/hyperframes/history/big`))
  assert.ok(existsSync(`${home}/.cache/hyperframes/history/gone/blob`))
  sweep(home, "--apply", "--builds", "--only", "transforms", "--only", "src-tauri/target")
  assert.ok(!existsSync(`${home}/.gradle/caches/8.0/transforms`))
  assert.ok(!existsSync(`${home}/Documents/nolambda/mono/apps/gen/src-tauri/target`))
  for (const kept of [".codex/packages/blob", ".gradle/caches/8.0/blob", "Documents/nolambda/other/target/blob", "Library/Caches/foo/blob"]) {
    assert.ok(existsSync(`${home}/${kept}`), kept)
  }
})

test("old npx packages and transcripts go, recent transcripts and memory notes stay", () => {
  const home = fakeHome()
  const old = 24 * 60
  put(home, ".npm/_npx/aaa/blob", 2, old)
  put(home, ".npm/_npx/bbb/blob", 2, 1)
  put(home, ".claude-work/projects/proj/old.jsonl", 11, old)
  put(home, ".claude-work/projects/proj/memory/note.md", 0, old)
  put(home, ".claude-work/projects/proj/week.jsonl", 0, 24 * 7)
  put(home, ".claude-work/projects/proj/now.jsonl", 11, 1)
  put(home, ".codex/sessions/2026/old.jsonl", 11, old)
  assert.match(sweep(home, "--dry-run").stdout, /11M {2}~\/\.claude-work\/projects transcripts +1 files older than 14d/)
  assert.equal(sweep(home, "--apply").status, 0)
  for (const gone of [".npm/_npx/aaa", ".claude-work/projects/proj/old.jsonl", ".codex/sessions/2026/old.jsonl"]) {
    assert.ok(!existsSync(`${home}/${gone}`), gone)
  }
  assert.ok(existsSync(`${home}/.npm/_npx/bbb/blob`))
  assert.ok(existsSync(`${home}/.claude-work/projects/proj/week.jsonl`))
  // --all drops the cutoff everywhere else, a session from today still stays
  assert.equal(sweep(home, "--apply", "--all").status, 0)
  for (const kept of [".claude-work/projects/proj/now.jsonl", ".claude-work/projects/proj/memory/note.md"]) {
    assert.ok(existsSync(`${home}/${kept}`), kept)
  }
})

test("bad options exit 1 with a hint", () => {
  const home = fakeHome()
  assert.equal(sweep(home, "--dry-run", "--sessions=0").status, 1)
  assert.equal(sweep(home, "--dry-run", "--only").status, 1)
  const bad = sweep(home, "--nope")
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /unknown option: --nope/)
  assert.equal(sweep(home, "--older-than", "x").status, 1)
  assert.equal(sweep(home, "analyze").status, 1, "the tabs need a terminal")
  assert.match(sweep(home, "--help").stdout, /sweep analyze \[PATH\]/)
})

test("top ranks folders by size, adds hints and deletes nothing", () => {
  const home = fakeHome()
  const result = sweep(home, "top", "--min", "1M", "--depth", "5")
  assert.equal(result.status, 0, result.stderr)
  const out = result.stdout
  // Documents holds 11M of build output, .gradle only 4M
  assert.ok(out.indexOf("Documents/") < out.indexOf(".gradle/"), out)
  assert.match(out, /build\/ +build output/)
  assert.match(out, /7\.0\/ +one per Gradle version/)
  assert.ok(existsSync(`${home}/Library/Caches/foo/blob`))
  assert.equal(sweep(home, "top", "--min", "x").status, 1)
  assert.equal(sweep(home, "top", `${home}/nope`).status, 1)
  assert.match(sweep(home, "top", "--nope").stderr, /unknown option: --nope/)
})
