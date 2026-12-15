// The plain output: --dry-run, --apply and option errors, against a fake HOME.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { test } from "node:test"

const here = new URL(".", import.meta.url).pathname
const main = `${here}../src/main.ts`

function fakeHome(): string {
  const home = mkdtempSync(`${tmpdir()}/sweep-home.`)
  execFileSync("sh", [`${here}fixture.sh`, home])
  return home
}

function sweep(home: string, ...args: string[]) {
  const env = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: `${home}/tmp/`,
    SWEEP_AGENT_TMP: `${home}/agent`,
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

test("bad options exit 1 with a hint", () => {
  const home = fakeHome()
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
