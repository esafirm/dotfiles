// Process, file and formatting helpers shared by every screen.
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"

export const HOME = homedir()
export const HOME_REAL = realOr(HOME)

export interface RunResult {
  code: number
  out: string
}

// Children still running when sweep exits are killed, so a find over a big
// tree does not outlive the app.
const live = new Set<ChildProcess>()

/** Runs a command without a shell and collects stdout. stderr is dropped. */
export function run(cmd: string, args: string[], cwd?: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"], cwd: cwd })
    live.add(child)
    const chunks: string[] = []
    child.stdout!.on("data", (data: Buffer) => {
      chunks.push(data.toString())
    })
    child.on("error", () => {
      live.delete(child)
      resolve({ code: 127, out: "" })
    })
    child.on("close", (code: number | null) => {
      live.delete(child)
      resolve({ code: code ?? 1, out: chunks.join("") })
    })
  })
}

/** Runs a command on the terminal, for sudo prompts and commands that print progress. */
export function runTty(argv: string[]): number {
  const result = spawnSync(argv[0]!, argv.slice(1), { stdio: "inherit" })
  return result.status ?? 1
}

export function killChildren() {
  for (const child of live) {
    child.kill("SIGTERM")
  }
  live.clear()
}

/** Runs `fn` over `items`, `n` at a time. */
export async function pool<T>(items: readonly T[], n: number, fn: (item: T) => Promise<void>) {
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next
      next++
      await fn(items[index]!)
    }
  }
  const workers: Promise<void>[] = []
  for (let i = 0; i < Math.min(n, items.length); i++) {
    workers.push(worker())
  }
  await Promise.all(workers)
}

export function lines(out: string): string[] {
  return out.split("\n").filter((line) => line !== "")
}

// --- Files -------------------------------------------------------------------

export function exists(path: string): boolean {
  return existsSync(path)
}

export function isDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

/** A directory, following a symlink to one. */
export function isDirFollow(path: string): boolean {
  try {
    return isDir(realpathSync(path))
  } catch {
    return false
  }
}

export function isFile(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

export function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

export function isSocket(path: string): boolean {
  try {
    return lstatSync(path).isSocket()
  } catch {
    return false
  }
}

/** Modification time in ms, 0 when it cannot be read. */
export function mtime(path: string): number {
  try {
    return lstatSync(path).mtimeMs
  } catch {
    return 0
  }
}

/** Entry names in a directory, hidden ones included, sorted. Empty when unreadable. */
export function ls(dir: string): string[] {
  try {
    return readdirSync(dir).sort()
  } catch {
    return []
  }
}

/** The full paths of entries in `dir` that pass `keep`. */
export function children(dir: string, keep?: (name: string) => boolean): string[] {
  const out: string[] = []
  for (const name of ls(dir)) {
    if (!keep || keep(name)) {
      out.push(`${dir}/${name}`)
    }
  }
  return out
}

export function realOr(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return ""
  }
}

export function readText(path: string): string {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}

export function canRead(dir: string): boolean {
  try {
    readdirSync(dir)
    return true
  } catch {
    return false
  }
}

export function base(path: string): string {
  const i = path.lastIndexOf("/")
  return i < 0 ? path : path.slice(i + 1)
}

export function parent(path: string): string {
  const i = path.lastIndexOf("/")
  return i <= 0 ? "/" : path.slice(0, i)
}

/** The dirs that hold, or are, one of the paths. */
export function within(dirs: readonly string[], paths: readonly string[]): Set<string> {
  const known = new Set(dirs)
  const holding = new Set<string>()
  for (const path of paths) {
    for (let dir = path; dir.length > 1; dir = parent(dir)) {
      if (known.has(dir)) holding.add(dir)
    }
  }
  return holding
}

/** ~/... for paths under HOME. */
export function tilde(path: string): string {
  for (const home of [HOME, HOME_REAL]) {
    if (home === "") continue
    if (path === home) return "~"
    if (path.startsWith(home + "/")) return "~/" + path.slice(home.length + 1)
  }
  return path
}

/** True when a tab or newline in the name would break a line-based list. */
export function oddName(...values: string[]): boolean {
  return values.some((value) => value.includes("\t") || value.includes("\n"))
}

// --- Sizes -------------------------------------------------------------------

/** Disk usage of one path in KB. */
export async function kb(path: string): Promise<number> {
  const { out } = await run("du", ["-sk", path])
  return parseInt(out, 10) || 0
}

/** Disk usage in KB of each path. */
export async function kbEach(paths: readonly string[]): Promise<Map<string, number>> {
  const sizes = new Map<string, number>()
  for (let i = 0; i < paths.length; i += 400) {
    const { out } = await run("du", ["-sk", ...paths.slice(i, i + 400)])
    for (const row of lines(out)) {
      const tab = row.indexOf("\t")
      sizes.set(row.slice(tab + 1), parseInt(row, 10) || 0)
    }
  }
  return sizes
}

/** Total disk usage of several paths in KB: du in batches, 8 at a time. */
export async function kbMany(paths: readonly string[]): Promise<number> {
  const batches: string[][] = []
  for (let i = 0; i < paths.length; i += 400) {
    batches.push(paths.slice(i, i + 400))
  }
  let total = 0
  await pool(batches, 8, async (batch) => {
    const { out } = await run("du", ["-sk", ...batch])
    for (const line of lines(out)) {
      total += parseInt(line, 10) || 0
    }
  })
  return total
}

/**
 * Like kb, but splits a huge cache by its children so du runs 8 wide, or by its grandchildren when it has few.
 * Looking into each of the 200k folders of a Gradle cache here would freeze the screen for half a minute.
 */
export async function kbWide(dir: string): Promise<number> {
  const top = children(dir)
  if (top.length > 64) return kbMany(top)
  const paths: string[] = []
  for (const child of top) {
    if (isDir(child)) {
      paths.push(...children(child))
    } else {
      paths.push(child)
    }
  }
  return kbMany(paths)
}

/** Free space on the volume holding HOME, in KB. */
/** The disk HOME is on, in K; -1 when df says nothing. APFS volumes share a container, so used + free is less than total. */
export async function diskKb(): Promise<{ free: number; total: number }> {
  const { out } = await run("df", ["-k", HOME])
  const cols = (lines(out)[1] ?? "").split(/\s+/)
  return { free: parseInt(cols[3] ?? "", 10) || -1, total: parseInt(cols[1] ?? "", 10) || -1 }
}

export async function freeKb(): Promise<number> {
  return (await diskKb()).free
}

export function fmtKb(k: number): string {
  if (k <= 0) return ""
  if (k >= 1048576) return `${(k / 1048576).toFixed(1)}G`
  if (k >= 1024) return `${Math.round(k / 1024)}M`
  return `${Math.round(k)}K`
}

/** "3d", "5mo": how long ago a time in ms was. */
export function ago(ms: number): string {
  if (ms <= 0) return ""
  const days = (Date.now() - ms) / 86400000
  if (days < 1) return "today"
  if (days < 60) return `${Math.floor(days)}d ago`
  if (days < 730) return `${Math.floor(days / 30)}mo ago`
  return `${Math.floor(days / 365)}y ago`
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** "3 Dec", or "3 Dec 2025" outside this year. */
export function shortDate(ms: number): string {
  const d = new Date(ms)
  const year = d.getFullYear() === new Date().getFullYear() ? "" : ` ${d.getFullYear()}`
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${year}`
}

/** Compares version-like names the way `sort -V` does. */
export function versionCompare(a: string, b: string): number {
  const pa = a.split(/(\d+)/)
  const pb = b.split(/(\d+)/)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? ""
    const y = pb[i] ?? ""
    if (x === y) continue
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) return parseInt(x, 10) - parseInt(y, 10)
    return x < y ? -1 : 1
  }
  return 0
}

/** The directory among `paths` with the highest version, or "". */
export function newestDir(paths: readonly string[]): string {
  const dirs = paths.filter((path) => isDir(path)).sort((a, b) => versionCompare(base(a), base(b)))
  return dirs[dirs.length - 1] ?? ""
}

// --- Markers -----------------------------------------------------------------
// find -newer compares against a file's mtime, so each cutoff is a file.

let scratch = ""

export function scratchDir(): string {
  if (scratch === "") {
    scratch = mkdtempSync(`${tmpdir()}/sweep.`)
  }
  return scratch
}

export function removeScratch() {
  if (scratch !== "") {
    rmSync(scratch, { recursive: true, force: true })
    scratch = ""
  }
}

export interface Marker {
  path: string
  ms: number
}

export function marker(name: string, ms: number): Marker {
  const path = `${scratchDir()}/${name}`
  writeFileSync(path, "")
  utimesSync(path, ms / 1000, ms / 1000)
  return { path, ms }
}

/** Midnight `days` days ago. */
export function daysAgo(days: number): number {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - days)
  return d.getTime()
}

// --- History -------------------------------------------------------------------

const STATE = `${HOME}/.local/state/sweep`

/** Appends what was removed to ~/.local/state/sweep/history.log. */
export function logAction(screen: string, ok: boolean, size: number, label: string, target: string) {
  try {
    mkdirSync(STATE, { recursive: true })
    const row = [new Date().toISOString(), screen, ok ? "ok" : "failed", String(size), label, target]
    appendFileSync(`${STATE}/history.log`, row.join("\t") + "\n")
  } catch {
    // history is best effort
  }
}
