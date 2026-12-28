// sweep top: a plain, size-ranked tree of what takes the space under a path. Reads only.
import { paint } from "./apply.ts"
import { base, diskKb, fmtKb, HOME, isDir, lines, ls, parent, pool, realOr, run, tilde } from "./sys.ts"

export interface TopOptions {
  path: string
  /** Levels shown below the path. */
  depth: number
  /** Rows smaller than this, in KB, fold into one "smaller" line. */
  minKb: number
  /** Most rows shown per folder. */
  limit: number
}

export function defaultTopOptions(): TopOptions {
  return { path: HOME, depth: 3, minKb: 1048576, limit: 10 }
}

/** "500M", "2G", "1.5G" or a bare number of MB, in KB; -1 when it is not a size. */
export function parseSize(text: string): number {
  const match = /^([0-9]+(?:\.[0-9]+)?)([KMGT]?)$/i.exec(text)
  if (match === null) return -1
  const unit = (match[2] ?? "").toUpperCase()
  const scale = unit === "K" ? 1 : unit === "G" ? 1048576 : unit === "T" ? 1073741824 : 1024
  return Math.round(parseFloat(match[1]!) * scale)
}

// What a big folder is and whether `sweep` already lists it. "sweep" means the
// clean tab has it (older than the age cutoff, or with --builds), so run that.
const HINTS: [RegExp, string][] = [
  [/^~\/\.gradle\/caches\/build-cache-1$/, "task outputs, sweep --build-cache"],
  [/^~\/\.gradle\/caches\/[0-9][^/]*\/transforms$/, "rebuilt on demand, sweep --builds"],
  [/^~\/\.gradle\/caches\/[0-9][^/]*$/, "one per Gradle version, sweep drops ones no project uses"],
  [/^~\/\.gradle\/caches\/modules-2$/, "downloaded dependencies, slow to fetch again"],
  [/^~\/\.gradle\/wrapper\/dists\/[^/]+$/, "Gradle distribution, sweep drops ones no project uses"],
  [/^~\/\.gradle$/, "Gradle home: caches, build cache, wrappers"],
  [/\/\.gradle\/configuration-cache$/, "rebuilt on demand, sweep"],
  [/\/\.gradle$/, "project Gradle state, rebuilt on demand"],
  [/\/build$/, "build output, sweep (or --builds when recent)"],
  [/\/\.(next|nuxt|output|svelte-kit|turbo)$/, "web build output, sweep (or --builds when recent)"],
  [/\/target$/, "Rust or Maven build output, sweep lists Rust ones (--builds when recent)"],
  [/\/node_modules$/, "reinstall with the package manager"],
  [/^~\/\.android\/avd\/gradle-managed$/, "Gradle recreates these"],
  [/^~\/\.android\/avd\/[^/]+\.avd$/, "emulator disk, remove in Device Manager if unused"],
  [/^~\/Library\/Android\/sdk\/system-images\//, "sweep lists images no AVD uses"],
  [/^~\/Library\/Android\/sdk\/ndk\/[^/]+$/, "sweep lists versions no project pins"],
  [/^~\/Library\/Caches\/Google\/Chrome$/, "browser cache"],
  [/^~\/Library\/Caches\/Homebrew$/, "brew cleanup --prune=all -s"],
  [/^~\/Library\/Developer\/Xcode\/DerivedData$/, "sweep"],
  [/^~\/Library\/Developer\/CoreSimulator/, "simulators, xcrun simctl delete unavailable"],
  [/^~\/\.npm$/, "npm cache, sweep"],
  [/^~\/\.npm\/_npx$/, "packages npx ran, sweep"],
  [/^~\/Library\/pnpm(\/store)?$/, "pnpm store prune"],
  [/^~\/\.cache\/uv$/, "uv cache prune"],
  [/^~\/\.codex\/(archived_)?sessions$/, "transcripts, sweep lists old ones"],
  [/^~\/\.claude[^/]*\/projects$/, "transcripts, sweep lists old ones"],
  [/^~\/\.Trash$/, "empty it, or sweep"],
]

function hint(path: string): string {
  const shown = tilde(path.replace(/^\/System\/Volumes\/Data/, ""))
  for (const [pattern, text] of HINTS) {
    if (pattern.test(shown)) return text
  }
  return ""
}

/** Sizes in KB for `root`'s children and what is below them, one du per child, 8 at a time. */
async function scan(root: string, depth: number, progress: (done: number, total: number, name: string) => void): Promise<Map<string, number>> {
  const sizes = new Map<string, number>()
  const names = ls(root)
  let done = 0
  await pool(names, 8, async (name) => {
    const path = root === "/" ? `/${name}` : `${root}/${name}`
    // -x stays on one volume, -d limits how deep rows are printed, not how deep du counts
    const { out } = await run("du", ["-kx", "-d", String(depth - 1), path])
    for (const line of lines(out)) {
      const tab = line.indexOf("\t")
      if (tab < 0) continue
      sizes.set(line.slice(tab + 1), parseInt(line.slice(0, tab), 10) || 0)
    }
    done++
    progress(done, names.length, name)
  })
  return sizes
}

function paintSize(kbValue: number, text: string): string {
  if (kbValue >= 10485760) return paint.red(text)
  if (kbValue >= 1048576) return paint.yellow(text)
  return text
}

export function renderTop(root: string, sizes: Map<string, number>, options: TopOptions): string[] {
  const kids = new Map<string, { path: string; kb: number }[]>()
  let total = 0
  for (const [path, size] of sizes) {
    const up = parent(path)
    if (up === root) total += size
    const list = kids.get(up)
    if (list === undefined) kids.set(up, [{ path, kb: size }])
    else list.push({ path, kb: size })
  }
  const out: string[] = []
  const walk = (path: string, level: number) => {
    const rows = (kids.get(path) ?? []).sort((a, b) => b.kb - a.kb)
    const shown = rows.filter((row) => row.kb >= options.minKb).slice(0, options.limit)
    for (const row of shown) {
      const size = fmtKb(row.kb).padStart(7)
      const percent = total > 0 ? `${Math.round((row.kb / total) * 100)}%`.padStart(4) : ""
      const note = hint(row.path)
      const name = base(row.path) + (isDir(row.path) ? "/" : "")
      out.push(`${paintSize(row.kb, size)} ${paint.dim(percent)}  ${"  ".repeat(level)}${name}${note ? "  " + paint.dim(note) : ""}`)
      if (level + 1 < options.depth) walk(row.path, level + 1)
    }
    const rest = rows.filter((row) => !shown.includes(row))
    if (rest.length > 0 && level > 0) {
      const sum = rest.reduce((acc, row) => acc + row.kb, 0)
      out.push(paint.dim(`${fmtKb(sum).padStart(7)}       ${"  ".repeat(level)}${rest.length} smaller`))
    }
  }
  walk(root, 0)
  return out
}

export async function reportTop(options: TopOptions): Promise<void> {
  const root = realOr(options.path)
  if (root === "" || !isDir(root)) {
    process.stderr.write(`sweep: ${options.path} is not a folder\n`)
    process.exitCode = 1
    return
  }
  const progress = process.stderr.isTTY === true
  const sizes = await scan(root, options.depth, (done, count, name) => {
    if (progress) process.stderr.write(`\r\u001b[K${paint.dim(`  scanning ${done}/${count} ${name}`)}`)
  })
  if (progress) process.stderr.write("\r\u001b[K")

  let total = 0
  for (const [path, size] of sizes) {
    if (parent(path) === root) total += size
  }
  const disk = await diskKb()
  const space = disk.free > 0 ? ` · ${fmtKb(disk.free)} free${disk.total > 0 ? ` of ${fmtKb(disk.total)}` : ""}` : ""
  console.log(`${paint.bold("sweep top")}  ${paint.dim(`· ${tilde(root)} · ${fmtKb(total) || "0"} counted${space}`)}`)
  console.log("")
  const rows = renderTop(root, sizes, options)
  if (rows.length === 0) console.log(paint.dim(`  nothing at ${fmtKb(options.minKb)} or more, try --min 100M`))
  for (const row of rows) console.log(row)
  console.log("")
  console.log(paint.dim(`rows of ${fmtKb(options.minKb)}+, ${options.limit} per folder, ${options.depth} levels. "sweep" in a note means the clean tab lists it.`))
}
