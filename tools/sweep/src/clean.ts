// The clean scan: caches, logs, temp, build output and worktrees that can go.
//
// Everything it deletes regenerates: app and toolchain caches, NDKs no
// project pins, logs, temporary files, Trash and build output. Source, config,
// credentials, backups and system images are never touched; those show up
// under "run these yourself" with the command to remove them.
import { installerArgs } from "./apply.ts"
import { type Action, addItem, type Store } from "./model.ts"
import {
  base,
  canRead,
  children,
  daysAgo,
  exists,
  HOME,
  isDir,
  isDirFollow,
  isFile,
  isLink,
  isSocket,
  kb,
  kbEach,
  kbMany,
  kbWide,
  lines,
  ls,
  type Marker,
  marker,
  mtime,
  newestDir,
  oddName,
  parent,
  pool,
  readText,
  realOr,
  run,
  shortDate,
  scratchDir,
  tilde,
  within,
} from "./sys.ts"
import { branchOf, findWorktrees, ignoredFiles, saveBlocker } from "./worktree.ts"

export interface CleanOptions {
  days: number
  wtDays: number
  all: boolean
  builds: boolean
  buildCache: boolean
  bcDays: number
  downloads: boolean
  containers: boolean
  /** Agent session temp idle for this many hours starts picked. */
  sessionHours: number
  /** Report and apply only touch rows whose label or path contains one of these. */
  only: string[]
  /** With only: matching kept rows that can be forced go too. */
  kept: boolean
  /** Worktrees that can go are removed. Off, they are kept rows. */
  worktrees: boolean
  roots: string[]
}

export function defaultCleanOptions(): CleanOptions {
  const options: CleanOptions = {
    days: 14,
    wtDays: 14,
    all: false,
    builds: false,
    buildCache: false,
    bcDays: 0,
    downloads: false,
    containers: false,
    sessionHours: 24,
    only: [],
    kept: false,
    worktrees: true,
    roots: [`${HOME}/Documents/bandlab`, `${HOME}/Documents/oss`, `${HOME}/Documents/nolambda`, `${HOME}/AndroidStudioProjects`],
  }
  return options
}

const TEMP_HOURS = 4

// a session temp folder this big (in KB) gets its own row
const BIG_SESSION = parseInt(process.env["SWEEP_BIG_SESSION_KB"] ?? "", 10) || 512000

const WEB_BUILDS = [".next", ".nuxt", ".output", ".svelte-kit", ".turbo"]

// a build folder with one of these holds something no build brings back
const SECRETS = ["*.session", "*.jks", "*.keystore", "*.p8", "*.p12", "*.pem", ".env", ".env.*"]

interface WorktreeRow {
  removable: boolean
  path: string
  why: string
  main: string
  /** Holds work that is on no branch yet. */
  unsaved: boolean
  /** For kept trees you may still remove: what happens to its work. save commits it to a branch, drop loses it. */
  force: { warning: string; save: boolean; drop: boolean } | null
  /** Files git ignores that no build brings back. */
  lost: string
}

/** Runs `fn` over `inputs` n at a time and returns the results in input order. */
async function ordered<T, R>(inputs: readonly T[], n: number, fn: (input: T) => Promise<R | null>): Promise<(R | null)[]> {
  const results: (R | null)[] = []
  for (let i = 0; i < inputs.length; i++) results.push(null)
  const indexes: number[] = inputs.map((_, i) => i)
  await pool(indexes, n, async (i) => {
    results[i] = await fn(inputs[i]!)
  })
  return results
}

const visible = (name: string) => !name.startsWith(".")

/** Scans everything and adds the rows to the store as it goes. */
export async function scanClean(store: Store, options: CleanOptions) {
  const now = Date.now()
  const M = marker("marker", options.all ? now : daysAgo(options.days))
  const WT = marker("wt-marker", daysAgo(options.wtDays))
  const TEMP = marker("temp-marker", now - TEMP_HOURS * 3600000)
  const SESSION = marker("session-marker", now - options.sessionHours * 3600000)
  const BUILD = options.builds ? marker("build-marker", now) : M
  let BC = BUILD
  if (options.buildCache && !options.builds) {
    BC = marker("bc-marker", options.bcDays === 0 ? now : daysAgo(options.bcDays))
  }
  const sdk = process.env["ANDROID_HOME"] || process.env["ANDROID_SDK_ROOT"] || `${HOME}/Library/Android/sdk`

  let cur = ""
  const section = (name: string) => {
    cur = name
    store.status = name
    store.changed()
  }
  // Measuring a few huge folders takes longer than the rest of the scan and slows it down, so
  // that waits until everything else is listed. `measure` returns a function that adds the rows.
  const later: { name: string; measure: () => Promise<() => void> }[] = []
  const defer = (name: string, measure: () => Promise<() => void>) => {
    store.open.add(name)
    if (!store.sections.includes(name)) store.sections.push(name)
    later.push({ name, measure })
  }
  const note = (label: string, reason = "") => {
    addItem(store, cur, { kind: "note", kb: 0, label, reason, detail: "", action: null })
  }
  const keep = (size: number, label: string, reason: string, detail = "", force?: { action: Action; warning: string; lost?: string }) => {
    addItem(store, cur, { kind: "keep", kb: size, label, reason, detail, action: null, force })
  }
  const plan = (size: number, label: string, reason: string, action: Action, detail: string) => {
    if (oddName(label, detail)) {
      note("skipped a path with a tab or newline in its name")
      return
    }
    addItem(store, cur, { kind: "del", kb: size, label, reason, detail, action })
  }
  const cmd = (size: number, label: string, shown: string, argv: string[]) => {
    if (oddName(label, shown)) {
      note("skipped a path with a tab or newline in its name")
      return
    }
    addItem(store, cur, { kind: "cmd", kb: size, label, reason: shown, detail: shown, action: { type: "cmd", argv } })
  }

  // --- Checks ------------------------------------------------------------------

  const newerFile = async (dir: string, m: Marker) => {
    const { out } = await run("find", [dir, "-type", "f", "-newer", m.path, "-print", "-quit"])
    return out !== ""
  }
  // nothing inside is newer than the marker. A dir whose own mtime is newer can only keep more.
  const stale = async (dir: string) => {
    if (options.all) return true
    if (mtime(dir) > M.ms) return false
    return !(await newerFile(dir, M))
  }
  const staleBuild = async (dir: string) => {
    if (options.all) return true
    if (mtime(dir) > BUILD.ms) return false
    return !(await newerFile(dir, BUILD))
  }
  // removing PATH when it holds 1M or more
  const report = async (path: string, label: string, reason = "") => {
    if (!exists(path)) return
    const size = await kb(path)
    if (size >= 1024) plan(size, label, reason, { type: "rm", path }, path)
  }
  // files older than the cutoff inside DIR
  const reportFiles = async (dir: string, label: string) => {
    if (!isDir(dir)) return
    const { out } = await run("find", [dir, "-type", "f", "!", "-newer", M.path, "-exec", "du", "-sk", "{}", "+"])
    const rows = lines(out)
    const size = rows.reduce((sum, row) => sum + (parseInt(row, 10) || 0), 0)
    if (rows.length > 0 && size >= 1024) {
      plan(size, label, `${rows.length} files older than ${options.days}d`, { type: "old_files", dir, marker: M.path }, dir)
    }
  }
  // caches expensive to rebuild, holding model downloads, or backups
  const skipCacheName = (name: string) => {
    if (name === "com.apple.Safari" || name.startsWith("com.apple.WebKit")) return false
    if (name.startsWith("com.apple.") || ["CloudKit", "Homebrew", "Google", "models", "hyperframes"].includes(name)) return true
    const heavy = ["ms-playwright", "puppeteer", "huggingface", "ollama", "whisper", "torch", "lm-studio"]
    if (heavy.some((prefix) => name.startsWith(prefix))) return true
    return /[Bb]ackup/.test(name) || /\.(bundle|bak|old)$/.test(name)
  }
  // stale top-level entries in a cache dir; with `fresh`, the rest show as kept rows you can force
  const sweepCacheRoot = async (root: string, reason: string, fresh = "") => {
    const dirs = children(root, visible).filter((d) => isDirFollow(d) && !isLink(d) && !skipCacheName(base(d)))
    const sizes = await ordered(dirs, 6, async (d) => {
      const old = await stale(d)
      if (!old && fresh === "") return null
      return { old, size: await kb(d) }
    })
    dirs.forEach((d, i) => {
      const row = sizes[i]
      if (!row || row.size < 1024) return
      if (row.old) plan(row.size, base(d), reason, { type: "rm", path: d }, d)
      else keep(row.size, base(d), `used in the last ${options.days}d`, d, { action: { type: "rm", path: d }, warning: fresh })
    })
  }

  // ~/.claude and any other profile next to it, like ~/.claude-work
  const claudeHomes = children(HOME, (name) => name === ".claude" || name.startsWith(".claude-")).filter(isDir)

  // every path a process has open or runs in, for the idle checks
  let openPaths: string[] = []

  // worktrees with work on no branch yet: a temp folder holding one stays
  let unsavedTrees: string[] = []

  // The candidates (each `depth` levels under base) where nothing changed
  // since the marker, no socket lives (a running service) and no process has
  // anything open.
  const idleFilter = async (cands: string[], m: Marker, root: string, depth: number) => {
    const busy = new Set<string>()
    const prefix = root + "/"
    const mark = (path: string) => {
      if (!path.startsWith(prefix)) return
      const parts = path.slice(prefix.length).split("/")
      if (parts.length < depth) return
      busy.add(prefix + parts.slice(0, depth).join("/"))
    }
    for (let i = 0; i < cands.length; i += 200) {
      const batch = cands.slice(i, i + 200)
      const { out } = await run("find", [...batch, "(", "-newer", m.path, "-o", "-type", "s", ")", "-print"])
      lines(out).forEach(mark)
    }
    openPaths.forEach(mark)
    unsavedTrees.forEach(mark)
    return cands.filter((c) => !busy.has(c))
  }

  // idle top-level entries of $TMPDIR, grouped by the name before the first
  // digit (47 apkSelect dirs are one row); small groups fold into "other"
  const scanTemp = async () => {
    const t = realOr((process.env["TMPDIR"] ?? "").replace(/\/$/, ""))
    if (t === "" || !isDir(t)) return
    const own = base(scratchDir())
    const skip = [own, ".LINKS", ".AddressBookLocks", "ai-trash"]
    const cands: string[] = []
    for (const name of ls(t)) {
      const e = `${t}/${name}`
      if (skip.includes(name) || name.startsWith("com.apple.") || oddName(name)) continue
      if (isLink(e) || isSocket(e) || mtime(e) > TEMP.ms) continue
      cands.push(e)
    }
    if (cands.length === 0) return
    const idle = await idleFilter(cands, TEMP, t, 1)
    if (idle.length === 0) return
    interface Group {
      key: string
      first: string
      paths: string[]
      size: number
    }
    const sizes = await kbEach(idle)
    const totals = new Map<string, number>()
    const keyOf = (path: string) => base(path).replace(/[0-9].*/, "")
    for (const path of idle) {
      totals.set(keyOf(path), (totals.get(keyOf(path)) ?? 0) + (sizes.get(path) ?? 0))
    }
    const groups = new Map<string, Group>()
    for (const path of idle) {
      let key = keyOf(path)
      if (key.length < 3 || (totals.get(key) ?? 0) < 10240) key = ""
      let group = groups.get(key)
      if (!group) {
        group = { key, first: base(path), paths: [], size: 0 }
        groups.set(key, group)
      }
      group.paths.push(path)
      group.size += sizes.get(path) ?? 0
    }
    const list = [...groups.values()].filter((g) => g.key !== "")
    const other = groups.get("")
    if (other) list.push(other)
    for (const g of list) {
      if (g.size < 1024) continue
      const label = g.key === "" ? "other temp entries" : g.paths.length === 1 ? g.first : `${g.key}*`
      const reason = g.paths.length > 1 ? `${g.paths.length} entries, idle ${TEMP_HOURS}h` : `idle ${TEMP_HOURS}h`
      plan(g.size, label, reason, { type: "rm_list", paths: g.paths, marker: TEMP.path }, g.paths.length === 1 ? g.paths[0]! : `${t}/${g.key}*`)
    }
  }

  // Chromium browsers copy their app into <user dir>/X/<app>.code_sign_clone
  // at launch and leave the copy behind when killed. The copies are APFS
  // clones, so they can free much less than du says.
  const scanClones = async () => {
    const tmp = process.env["TMPDIR"]
    if (!tmp) return
    const x = realOr(`${tmp.replace(/\/$/, "")}/../X`)
    if (x === "") return
    for (const c of children(x, (name) => name.endsWith(".code_sign_clone"))) {
      if (!isDir(c)) continue
      const app = base(c).replace(/\.code_sign_clone$/, "")
      const cands = children(c, (name) => name.startsWith("code_sign_clone.")).filter(
        (d) => isDir(d) && mtime(d) <= TEMP.ms,
      )
      if (cands.length === 0) continue
      const idle = await idleFilter(cands, TEMP, c, 1)
      if (idle.length === 0) continue
      plan(await kbMany(idle), `${app} app copies`, `${idle.length} left over, clones may free less`, { type: "rm_list", paths: idle, marker: TEMP.path }, c)
    }
  }

  // Claude Code keeps each session's scratchpad in /private/tmp/claude-UID/PROJECT/SESSION.
  // Sessions idle for a day (--sessions=N: N hours) that no process has open can go.
  // Ones idle for 4 hours are kept rows you can still pick. Big ones get their own
  // row, the rest one per project. A recent transcript means the session is in use.
  const scanAgentTmp = async () => {
    const uid = (await run("id", ["-u"])).out.trim()
    const root = realOr(process.env["SWEEP_AGENT_TMP"] || `/private/tmp/claude-${uid}`)
    if (root === "") return
    const cands: string[] = []
    const usedAt = new Map<string, number>()
    for (const project of children(root, visible)) {
      for (const s of children(project, visible)) {
        if (!isDir(s) || oddName(s)) continue
        let used = mtime(s)
        for (const home of claudeHomes) used = Math.max(used, mtime(`${home}/projects/${base(project)}/${base(s)}.jsonl`))
        cands.push(s)
        usedAt.set(s, used)
      }
    }
    const idleSince = async (m: Marker, list: string[]): Promise<string[]> => {
      const old = list.filter((s) => (usedAt.get(s) ?? 0) <= m.ms)
      return idleFilter(old, m, root, 2)
    }
    const picked = await idleSince(SESSION, cands)
    const recent = SESSION.ms < TEMP.ms ? await idleSince(TEMP, cands.filter((s) => !picked.includes(s))) : []
    const sizes = await kbEach([...picked, ...recent])
    const dashed = HOME.replace(/[/.]/g, "-")
    const rows = (list: string[], add: (size: number, label: string, count: string, paths: string[], detail: string) => void) => {
      const byProject = new Map<string, string[]>()
      for (const s of list) {
        const project = base(parent(s))
        const name = project.startsWith(dashed + "-") ? project.slice(dashed.length + 1) : project
        const size = sizes.get(s) ?? 0
        if (size >= BIG_SESSION) {
          add(size, `claude tmp ${name} ${base(s).slice(0, 8)}`, "1 session", [s], s)
          continue
        }
        const group = byProject.get(name) ?? []
        group.push(s)
        byProject.set(name, group)
      }
      for (const [name, group] of byProject) {
        const size = group.reduce((sum, s) => sum + (sizes.get(s) ?? 0), 0)
        if (size >= 10240) add(size, `claude tmp ${name}`, `${group.length} sessions`, group, parent(group[0]!))
      }
    }
    rows(picked, (size, label, count, paths, detail) => {
      plan(size, label, `${count}, idle ${options.sessionHours}h`, { type: "rm_list", paths, marker: SESSION.path }, detail)
    })
    rows(recent, (size, label, count, paths, detail) => {
      keep(size, label, `${count}, used in the last ${options.sessionHours}h`, detail, {
        action: { type: "rm_list", paths, marker: TEMP.path },
        warning: "a session you resume loses its scratch files",
      })
    })
  }

  // Transcripts past the cutoff. Those sessions can no longer be resumed or searched.
  // Only the .jsonl files go: Claude keeps its memory notes next to them.
  const scanTranscripts = async () => {
    // --all and --older-than 0 must not reach the transcripts of running sessions
    const old = marker("transcript-marker", daysAgo(Math.max(1, options.days)))
    const dirs = [`${HOME}/.codex/sessions`, `${HOME}/.codex/archived_sessions`, ...claudeHomes.map((home) => `${home}/projects`)]
    for (const dir of dirs.filter(isDir)) {
      const { out } = await run("find", [dir, "-type", "f", "-name", "*.jsonl", "!", "-newer", old.path, "-exec", "du", "-sk", "{}", "+"])
      const files = lines(out)
      const size = files.reduce((sum, row) => sum + (parseInt(row, 10) || 0), 0)
      if (size < 10240) continue
      const reason = `${files.length} files older than ${Math.max(1, options.days)}d, those sessions can't be resumed after`
      plan(size, `${tilde(dir)} transcripts`, reason, { type: "old_files", dir, marker: old.path, name: "*.jsonl" }, dir)
    }
  }

  // Antigravity keeps each session's scratch files in brain/SESSION/scratch, next to the
  // conversation. They can be traces or recordings no build brings back, so they stay
  // unless picked, and can only be picked once the whole session is past the cutoff.
  const scanAntigravity = async () => {
    // --all and --older-than 0 must not reach running sessions
    const old = marker("antigravity-marker", daysAgo(Math.max(1, options.days)))
    const homes = [...children(`${HOME}/.t3/userdata/providers/antigravity`, visible).map((d) => `${d}/antigravity-acp`), `${HOME}/.gemini/antigravity-cli`]
    for (const home of homes) {
      const brain = realOr(`${home}/brain`)
      if (brain === "") continue
      const used = (id: string) => Math.max(...["db", "db-wal", "pb"].map((ext) => mtime(`${home}/conversations/${id}.${ext}`)))
      const sessions = children(brain, visible).filter((s) => isDir(`${s}/scratch`) && !oddName(s) && used(base(s)) <= old.ms)
      if (sessions.length === 0) continue
      const idle = (await idleFilter(sessions, old, brain, 1)).map((s) => `${s}/scratch`)
      if (idle.length === 0) continue
      const sizes = await kbEach(idle)
      const big = idle.filter((s) => (sizes.get(s) ?? 0) >= 1024)
      if (big.length === 0) continue
      // a repo in there may hold commits that are nowhere else
      const repos = within(big, lines((await run("find", [...big, "-name", ".git", "-print", "-prune"])).out))
      for (const s of big.filter((path) => repos.has(path))) keep(sizes.get(s) ?? 0, `antigravity scratch ${base(parent(s)).slice(0, 8)}`, "holds a git repo, check by hand", s)
      const paths = big.filter((s) => !repos.has(s))
      const size = paths.reduce((sum, s) => sum + (sizes.get(s) ?? 0), 0)
      if (size >= 10240) {
        keep(size, "antigravity scratch files", `${paths.length} sessions untouched ${Math.max(1, options.days)}d, may hold traces or notes`, brain, {
          action: { type: "rm_list", paths, marker: old.path },
          warning: "files the agent saved there, like traces and recordings, can't be recreated. conversations stay",
        })
      }
    }
  }

  // --- Worktrees -----------------------------------------------------------------
  // Clean ones whose commits are on a branch can go. On GitHub the latest
  // commit must be a PR head: merged or closed goes now, ready for review after
  // --older-than days, drafts stay.

  let ghMissing: boolean | null = null

  const prCheck = async (wt: string, head: string) => {
    const result = { keep: false, note: "", done: false }
    const url = (await run("git", ["-C", wt, "remote", "get-url", "origin"])).out.trim()
    if (!/github\.com[:/]/.test(url)) return result
    if (ghMissing === null) ghMissing = (await run("gh", ["--version"])).code === 127
    if (ghMissing) return { keep: true, note: "gh not installed", done: false }
    const repo = url.replace(/^.*github\.com[:/]/, "").replace(/\.git$/, "").replace(/\/$/, "")
    const jq = `[.[] | select(.head.sha == "${head}")][0] | select(. != null) | "\\(.number) \\(.state) \\(.draft) \\(.merged_at != null)"`
    const { code, out } = await run("gh", ["api", `repos/${repo}/commits/${head}/pulls`, "--jq", jq])
    if (code !== 0) return { keep: true, note: "PR lookup failed, latest commit may not be pushed", done: false }
    if (out.trim() === "") return { keep: true, note: "latest commit is not the head of a PR", done: false }
    const [number, state, draft, merged] = out.trim().split(" ")
    if (merged === "true") return { keep: false, note: `PR #${number} merged`, done: true }
    if (state === "closed") return { keep: false, note: `PR #${number} closed`, done: true }
    if (draft === "true") return { keep: true, note: `PR #${number} is a draft`, done: false }
    return { keep: false, note: `PR #${number} open, ready for review`, done: false }
  }

  // checkout files, commits and the index, ignoring --all
  const staleWorktree = async (wt: string) => {
    const files = await run("find", [wt, "-type", "f", "!", "-name", ".git", "-newer", WT.path, "-print", "-quit"])
    if (files.code !== 0 || files.out !== "") return false
    const commit = await run("git", ["-C", wt, "log", "-1", `--since=${options.wtDays} days ago`, "--format=%H"])
    if (commit.code !== 0 || commit.out.trim() !== "") return false
    const gitdir = await run("git", ["-C", wt, "rev-parse", "--absolute-git-dir"])
    if (gitdir.code !== 0) return false
    const meta = await run("find", [gitdir.out.trim(), "-maxdepth", "1", "-type", "f", "(", "-name", "index", "-o", "-name", "HEAD", ")", "-newer", WT.path, "-print", "-quit"])
    return meta.code === 0 && meta.out === ""
  }

  const verdict = async (wt: string): Promise<WorktreeRow> => {
    const row = await judge(wt)
    if (!row.force) return row
    const files = await ignoredFiles(wt)
    row.lost = files.slice(0, 3).join(", ") + (files.length > 3 ? ` and ${files.length - 3} more` : "")
    return row
  }

  const judge = async (wt: string): Promise<WorktreeRow> => {
    const row: WorktreeRow = { removable: false, path: wt, why: "", main: "", unsaved: false, force: null, lost: "" }
    const list = await run("git", ["-C", wt, "worktree", "list", "--porcelain"])
    row.main = (lines(list.out).find((line) => line.startsWith("worktree ")) ?? "").slice(9)
    const mainReal = row.main !== "" && isDir(row.main) ? realOr(row.main) : ""
    if (mainReal === "" || mainReal === wt) {
      row.why = "main checkout"
      return row
    }
    const status = await run("git", ["--no-optional-locks", "-C", wt, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"])
    if (status.code !== 0) {
      row.why = "git status failed"
      return row
    }
    const dirty = lines(status.out).length
    if (dirty > 0) {
      row.why = `${dirty} uncommitted changes`
      row.unsaved = true
      const blocker = await saveBlocker(wt)
      if (blocker !== "") {
        row.force = { warning: `its ${dirty} uncommitted changes are lost for good, they can't be committed: ${blocker}`, save: false, drop: true }
      } else {
        const branch = (await branchOf(wt)) || "a new sweep/ branch"
        row.force = { warning: `its changes are committed to ${branch}`, save: true, drop: false }
      }
      return row
    }
    const head = await run("git", ["-C", wt, "rev-parse", "HEAD"])
    if (head.code !== 0) {
      row.why = "git failed"
      return row
    }
    const sha = head.out.trim()
    const refs = await run("git", ["-C", wt, "for-each-ref", "--contains", sha, "--count=1", "refs/heads", "refs/tags", "--format=%(refname)"])
    if (refs.out.trim() === "") {
      row.why = "commits not on a branch"
      row.unsaved = true
      const blocker = await saveBlocker(wt)
      if (blocker !== "") {
        row.why += `, ${blocker}`
        return row
      }
      row.force = { warning: "its commits move to a new sweep/ branch", save: true, drop: false }
      return row
    }
    // from here on the commits are on a branch: it stays, only the checkout goes
    row.force = { warning: "the branch and its commits stay, only the checkout goes", save: false, drop: false }
    const pr = await prCheck(wt, sha)
    if (pr.keep) {
      row.why = pr.note
      return row
    }
    if (pr.done) {
      row.why = pr.note
      row.removable = true
      return row
    }
    if (!(await staleWorktree(wt))) {
      row.why = `${pr.note ? pr.note + ", " : ""}used in the last ${options.wtDays}d`
      return row
    }
    row.why = `${pr.note || "clean"}, untouched ${options.wtDays}d`
    row.removable = true
    return row
  }

  // exact, unlocked linked worktrees
  const discoverWorktrees = async () => {
    const cands = await findWorktrees(HOME, options.roots)
    const found = await ordered(cands, 8, async (wt) => {
      const { code, out } = await run("git", ["-C", wt, "rev-parse", "--show-toplevel", "--absolute-git-dir"])
      if (code !== 0) return null
      const [top, gitdir] = lines(out)
      const real = realOr(wt)
      if (real === "" || real !== realOr(top ?? "")) return null
      if (exists(`${gitdir}/locked`)) return null
      return real
    })
    return [...new Set(found.filter((wt): wt is string => wt !== null))].sort()
  }

  // --- Scan --------------------------------------------------------------------

  store.scanning = true
  store.status = "worktrees and their PRs"
  store.changed()

  // Verdicts come first, so the Gradle and build output scans skip trees that
  // may go away.
  const worktreeRows = await ordered(await discoverWorktrees(), 8, (wt) => verdict(wt))
  const wtRows = worktreeRows.filter((row): row is WorktreeRow => row !== null)
  const going = (row: WorktreeRow) => row.removable && options.worktrees
  const keptTrees = wtRows.filter((row) => !going(row)).map((row) => row.path)
  const goingTrees = wtRows.filter(going).map((row) => row.path)
  unsavedTrees = wtRows.filter((row) => row.unsaved).map((row) => row.path)

  section("system caches")
  await sweepCacheRoot(`${HOME}/Library/Caches`, "app cache")
  // Google holds Chrome and Android Studio side by side, so split it per app
  await sweepCacheRoot(`${HOME}/Library/Caches/Google`, "app cache")
  await sweepCacheRoot(`${HOME}/.cache`, "user cache")
  if (options.containers) {
    for (const c of children(`${HOME}/Library/Containers`, visible)) {
      const name = base(c)
      if (name.startsWith("com.apple.") || name.startsWith("com.docker.")) continue
      const cache = `${c}/Data/Library/Caches`
      if (!isDirFollow(cache) || isLink(cache) || !(await stale(cache))) continue
      await report(cache, name, "container cache")
    }
  } else {
    note("sandboxed app caches skipped", "(--containers to include, slow)")
  }

  section("logs and temp")
  await reportFiles(`${HOME}/Library/Logs`, "user logs")
  openPaths = lines((await run("lsof", ["-nP", "-Fn"])).out)
    .filter((line) => line.startsWith("n"))
    .map((line) => line.slice(1))
  await reportFiles(`${HOME}/.android/metrics/spool`, "android studio usage stats")
  // Firebase tools append to one log forever. A log a process has open frees nothing when deleted.
  const fireLog = realOr(`${HOME}/.cache/firebase/firebase-debug.log`)
  if (fireLog !== "" && !store.items.some((item) => item.detail === `${HOME}/.cache/firebase`)) {
    const size = await kb(fireLog)
    if (size >= 10240 && openPaths.includes(fireLog)) keep(size, "firebase debug log", "open in a running process, quit it first", fireLog)
    else if (size >= 10240) plan(size, "firebase debug log", "firebase starts a new one", { type: "rm", path: fireLog }, fireLog)
  }
  await scanTemp()
  await scanClones()
  await scanAgentTmp()

  section("trash and downloads")
  const trashDir = `${HOME}/.Trash`
  if (isDir(trashDir)) {
    if (canRead(trashDir)) {
      for (const item of children(trashDir)) {
        plan(await kb(item), base(item), "in Trash", { type: "rm", path: item }, item)
      }
    } else {
      note("Trash not readable", "(grant Full Disk Access to your terminal)")
    }
  }
  const downloads = `${HOME}/Downloads`
  if (isDir(downloads)) {
    const rows = lines((await run("find", [...installerArgs(downloads, M.path), "-exec", "du", "-sk", "{}", "+"])).out)
    if (rows.length > 0) {
      const size = rows.reduce((sum, row) => sum + (parseInt(row, 10) || 0), 0)
      if (options.downloads) {
        plan(size, "old installers in Downloads", `${rows.length} files`, { type: "installers", dir: downloads, marker: M.path }, downloads)
      } else {
        keep(size, "old installers in Downloads", `${rows.length} files, sweep --downloads`)
      }
    }
  }

  section("gradle")
  // One find per root fills the lists the gradle, project and android scans
  // read. Files: build scripts, catalogs, properties and convention plugins.
  // Dirs: build, .gradle and web build output up to depth 4, build dirs under src/ left out,
  // and Cargo's target up to depth 5, which it marks with a CACHEDIR.TAG.
  const projFiles: string[] = []
  const projDirs: string[] = []
  const walks = [
    ...[...new Set(options.roots.map((root) => realOr(root)).filter((root) => root !== ""))].map((root) => ({ root, depth: 7 })),
    ...keptTrees.map((root) => ({ root, depth: 4 })),
  ].filter((walk) => isDirFollow(walk.root))
  const walked = await ordered(walks, 4, async (walk) => {
    const args = [
      walk.root, "-mindepth", "1", "-maxdepth", String(walk.depth),
      "(", "-name", "node_modules", "-o", "-name", ".git", "-o", "-name", "Pods", ")", "-prune",
      "-o", "-type", "d", "(", "-name", "build", "-o", "-name", ".gradle", ...WEB_BUILDS.flatMap((name) => ["-o", "-name", name]), ")", "-prune", "-print",
      "-o", "-type", "d", "-name", "target", "-exec", "test", "-f", "{}/CACHEDIR.TAG", ";", "-prune", "-print",
      "-o", "-type", "f", "(", "-name", "*.gradle", "-o", "-name", "*.gradle.kts", "-o", "-name", "*.toml",
      "-o", "-name", "*.properties", "-o", "-path", "*/buildSrc/*.kt", "-o", "-path", "*/build-logic/*.kt", ")", "-print",
    ]
    return { root: walk.root, found: lines((await run("find", args)).out) }
  })
  for (const walk of walked) {
    if (walk === null) continue
    for (const path of walk.found) {
      const rel = path.slice(walk.root.length + 1)
      const parts = rel.split("/")
      const name = parts[parts.length - 1]
      if (name === "target") {
        if (parts.length <= 5) projDirs.push(path)
      } else if (name === "build" || name === ".gradle" || WEB_BUILDS.includes(name!)) {
        if (parts.length <= 4 && !(name === "build" && /(^|\/)src\//.test(rel))) projDirs.push(path)
      } else {
        projFiles.push(path)
      }
    }
  }

  // a worktree under a root is walked twice, and one that goes takes its build output along
  const buildDirs = [...new Set(projDirs)].filter((path) => !goingTrees.some((wt) => path.startsWith(wt + "/")))

  // a Gradle version is "in use" when a wrapper in one of the roots asks for it
  const referenced = new Set<string>()
  for (const path of projFiles.filter((p) => p.endsWith("/gradle-wrapper.properties"))) {
    for (const line of readText(path).split("\n")) {
      const match = /^distributionUrl.*gradle-([0-9]+(?:\.[0-9]+)+)-(?:bin|all)\.zip/.exec(line)
      if (match) referenced.add(match[1]!)
    }
  }
  // a daemon running now is in use even if its wrapper is gone
  const running = new Set<string>()
  for (const match of (await run("ps", ["-axo", "command"])).out.matchAll(/GradleDaemon ([0-9]+(?:\.[0-9]+)+)/g)) {
    running.add(match[1]!)
  }
  const digits = (name: string) => /^[0-9]/.test(name)

  // extracted dependencies of the versions still in use, rebuilt by the next build
  if (referenced.size > 0) {
    defer("gradle", async () => {
      const dirs = children(`${HOME}/.gradle/caches`, digits).filter((d) => referenced.has(base(d)) && isDir(`${d}/transforms`))
      const rows = await ordered(dirs, 1, async (d) => ({ transforms: `${d}/transforms`, v: base(d), size: await kbWide(`${d}/transforms`), old: await staleBuild(`${d}/transforms`) }))
      return () => {
        for (const row of rows) {
          if (row === null || row.size < 10240) continue
          const { transforms, v, size } = row
          if (running.has(v)) keep(size, `gradle ${v} transforms`, "a daemon uses it, gradlew --stop", transforms)
          else if (row.old) plan(size, `gradle ${v} transforms`, "the next build recreates it", { type: "rm", path: transforms }, transforms)
          else keep(size, `gradle ${v} transforms`, `used in the last ${options.days}d, sweep --builds`, transforms, { action: { type: "rm", path: transforms }, warning: "the next build with this Gradle is slower" })
        }
      }
    })
  }
  if (referenced.size === 0) {
    note("no gradle-wrapper.properties under the roots, skipped", "(pass --root to point at your projects)")
  } else {
    for (const d of children(`${HOME}/.gradle/caches`, digits)) {
      const v = base(d)
      if (!isDir(d) || referenced.has(v)) continue
      const size = await kbWide(d)
      if (running.has(v)) {
        keep(size, `gradle ${v} cache`, "a daemon uses it, gradlew --stop", d)
      } else if (size >= 1024) {
        plan(size, `gradle ${v} cache`, "no project uses it", { type: "rm", path: d }, d)
      }
    }
    for (const d of children(`${HOME}/.gradle/wrapper/dists`, (name) => name.startsWith("gradle-"))) {
      const v = base(d).replace(/^gradle-/, "").replace(/-(bin|all)$/, "")
      if (!isDir(d) || referenced.has(v)) continue
      if (running.has(v)) {
        keep(await kb(d), `gradle ${v} distribution`, "a daemon uses it, gradlew --stop", d)
      } else {
        await report(d, `gradle ${v} distribution`, "no project uses it")
      }
    }
    // build cache entries, one row per last-used range. Gradle touches an entry each
    // time it is used, so mtime is "last used". Ranges past the cutoff start picked,
    // newer ones are kept rows you can still pick, after a confirm.
    const bc = `${HOME}/.gradle/caches/build-cache-1`
    if (isDir(bc)) {
      const cutoffDays = BC.ms >= now ? 0 : Math.max(0, Math.round((daysAgo(0) - BC.ms) / 86400000))
      // range edges in days ago, newest first; the cutoff is always an edge
      const edges = [...new Set([1, 7, 30, 90, cutoffDays])].filter((d) => d > 0).sort((a, b) => a - b)
      const bounds = [marker("bc-now", now), ...edges.map((d) => marker(`bc-${d}`, daysAgo(d)))]
      interface Range {
        n: number
        size: number
        oldest: number
        newest: number
      }
      const ranges: Range[] = bounds.map(() => ({ n: 0, size: 0, oldest: Infinity, newest: 0 }))
      // stat runs 8 wide in the background: 200k+ entries through lstat here would hold the
      // screen for over 10s (each call costs ~60µs in the compiled runtime)
      const files = lines((await run("find", [bc, "-type", "f"])).out)
      const batches: string[][] = []
      for (let i = 0; i < files.length; i += 2000) batches.push(files.slice(i, i + 2000))
      const secs = bounds.map((b) => Math.floor(b.ms / 1000))
      await pool(batches, 8, async (batch) => {
        for (const row of lines((await run("stat", ["-f", "%m %b", ...batch])).out)) {
          const space = row.indexOf(" ")
          const used = parseInt(row.slice(0, space), 10) || 0
          // touched after the scan started: the delete skips it too
          if (used > secs[0]!) continue
          let i = 0
          while (i + 1 < secs.length && used <= secs[i + 1]!) i++
          const range = ranges[i]!
          range.n++
          range.size += (parseInt(row.slice(space + 1), 10) || 0) / 2
          range.oldest = Math.min(range.oldest, used * 1000)
          range.newest = Math.max(range.newest, used * 1000)
        }
      })
      ranges.forEach((range, i) => {
        if (range.n === 0) return
        const from = i === 0 ? 0 : edges[i - 1]!
        const to = edges[i]
        const label = to === undefined ? `build cache, unused ${from}d+` : from === 0 ? `build cache, used in the last ${to}d` : `build cache, used ${from}-${to}d ago`
        const span = shortDate(range.oldest) === shortDate(range.newest) ? shortDate(range.newest) : `${shortDate(range.oldest)} to ${shortDate(range.newest)}`
        const reason = `${range.n} files, last used ${span}`
        const action: Action = { type: "build_cache", dir: bc, marker: bounds[i]!.path, after: bounds[i + 1]?.path }
        if (from >= cutoffDays) plan(range.size, label, reason, action, bc)
        else if (range.size >= 1024) keep(range.size, label, reason, bc, { action, warning: "Gradle runs those tasks again instead of reusing their output" })
      })
    }
    // downloaded JDK archives are redundant once Gradle extracted them
    const jdks = `${HOME}/.gradle/jdks`
    const archives = children(jdks, (name) => name.endsWith(".tar.gz") || name.endsWith(".zip")).filter(isFile)
    if (archives.length > 0) {
      plan(await kbMany(archives), "jdk archives", `${archives.length} files, already extracted`, { type: "jdk_archives", dir: jdks }, jdks)
    }
    for (const d of children(`${HOME}/.gradle/daemon`, digits)) {
      const v = base(d)
      if (!isDir(d) || referenced.has(v)) continue
      if (await staleBuild(d)) await report(d, `gradle ${v} daemon logs`)
    }
  }

  // scans Gradle could not upload yet
  const scans = `${HOME}/.gradle/build-scan-data`
  if (isDir(scans)) {
    const rows = lines((await run("find", [scans, "-type", "f", "-name", "*.scan", "!", "-newer", M.path, "-exec", "du", "-sk", "{}", "+"])).out)
    const size = rows.reduce((sum, row) => sum + (parseInt(row, 10) || 0), 0)
    if (size >= 10240) {
      keep(size, "old build scans", `${rows.length} files older than ${options.days}d, maybe never uploaded`, scans, {
        action: { type: "old_files", dir: scans, marker: M.path, name: "*.scan" },
        warning: "scans that were never uploaded can't be opened on the scan server",
      })
    }
  }

  section("project artifacts")
  interface Found {
    path: string
    size: number
    reason: string
    /** A git repo, login or key inside, so the folder stays. */
    secret: string
  }
  const recent: string[] = []
  const projectRows = await ordered(buildDirs, 6, async (d): Promise<Found[]> => {
    const found: Found[] = []
    if (d.endsWith("/.gradle")) {
      for (const sub of children(d, (name) => name === "configuration-cache" || digits(name))) {
        if (!isDir(sub) || referenced.has(base(sub))) continue
        if (!(await staleBuild(sub))) {
          if (!digits(base(sub))) recent.push(sub)
          continue
        }
        const size = await kb(sub)
        if (size >= 10240) found.push({ path: sub, size, reason: "project cache", secret: "" })
      }
      return found
    }
    // cheap recency check first: most build dirs are recent and stop here
    if (!(await staleBuild(d))) {
      recent.push(d)
      return found
    }
    // never delete a checkout, even one named build
    if (exists(`${d}/.git`)) return found
    const repo = (await run("find", [d, "-maxdepth", "3", "-name", ".git", "-print", "-quit"])).out !== ""
    // nor one with files git tracks
    if ((await run("git", ["-C", parent(d), "ls-files", "--", base(d)])).out !== "") return found
    const web = WEB_BUILDS.includes(base(d))
    const cargo = base(d) === "target"
    // a dev server or a cargo build is running on it
    if ((web || cargo) && openPaths.some((path) => path.startsWith(d + "/"))) return found
    const size = await kb(d)
    if (size < 10240) return found
    const secrets = SECRETS.flatMap((name, i) => (i === 0 ? ["-name", name] : ["-o", "-name", name]))
    const secret = repo ? "a git repo" : lines((await run("find", [d, "-maxdepth", "3", "-type", "f", "(", ...secrets, ")", "-print", "-quit"])).out)[0]
    found.push({ path: d, size, reason: web ? "web build output" : cargo ? "cargo build output" : "build output", secret: secret === undefined ? "" : base(secret) })
    return found
  })
  for (const rows of projectRows) {
    for (const row of rows ?? []) {
      if (row.secret !== "") keep(row.size, tilde(row.path), `holds ${row.secret}, check by hand`, row.path)
      else plan(row.size, tilde(row.path), row.reason, { type: "rm", path: row.path }, row.path)
    }
  }
  // Build output still in use: one kept row per checkout, with the same checks as above
  const RECENT = marker("recent-marker", now)
  const checkoutOf = (path: string): { dir: string; git: boolean } => {
    for (let dir = parent(path); dir.length > 1 && dir !== HOME; dir = parent(dir)) {
      if (exists(`${dir}/.git`)) return { dir, git: true }
    }
    const root = walks.map((walk) => walk.root).filter((dir) => path.startsWith(dir + "/")).sort((a, b) => b.length - a.length)[0] ?? parent(path)
    const rest = path.slice(root.length + 1).split("/")
    return { dir: rest.length > 1 ? `${root}/${rest[0]!}` : root, git: false }
  }
  const checkouts = new Map<string, { git: boolean; paths: string[] }>()
  for (const path of recent.sort()) {
    const { dir, git } = checkoutOf(path)
    const group = checkouts.get(dir) ?? { git, paths: [] }
    group.paths.push(path)
    checkouts.set(dir, group)
  }
  if (checkouts.size > 0) defer("project artifacts", async () => {
    const recentRows = await ordered([...checkouts], 4, async ([dir, group]) => {
      const blocked: { path: string; size: number; why: string }[] = []
      const inside: string[] = openPaths.filter((path) => path.startsWith(dir + "/"))
      const names = SECRETS.flatMap((name, i) => (i === 0 ? ["-name", name] : ["-o", "-name", name]))
      for (let i = 0; i < group.paths.length; i += 400) {
        const batch = group.paths.slice(i, i + 400)
        const held = await run("find", [...batch, "-maxdepth", "3", "(", "-name", ".git", "-o", "-type", "f", "(", ...names, ")", ")", "-print"])
        const files = lines(held.out)
        inside.push(...files)
        for (const path of within(batch, files)) {
          const file = files.find((name) => name.startsWith(path + "/")) ?? ""
          blocked.push({ path, size: await kb(path), why: base(file) === ".git" ? "a git repo" : base(file) })
        }
        if (!group.git) continue
        const tracked = await run("git", ["-C", dir, "ls-files", "-z", "--", ...batch.map((path) => path.slice(dir.length + 1))])
        if (tracked.code !== 0) return null
        for (const file of tracked.out.split("\0")) if (file !== "") inside.push(`${dir}/${file}`)
      }
      const held = within(group.paths, inside)
      const paths = group.paths.filter((path) => !held.has(path))
      return { dir, paths, size: await kbMany(paths), blocked }
    })
    return () => {
      for (const row of recentRows) {
        if (row === null) continue
        for (const { path, size, why } of row.blocked) if (size >= 10240) keep(size, tilde(path), `holds ${why}, check by hand`, path)
        if (row.size < 10240) continue
        keep(row.size, `${tilde(row.dir)} build output`, `${row.paths.length} folders used in the last ${options.days}d, sweep --builds`, row.dir, {
          action: { type: "rm_list", paths: row.paths, marker: RECENT.path },
          warning: "the next build there starts from scratch",
        })
      }
    }
  })

  section("android")
  for (const avd of children(`${HOME}/.android/avd`, (name) => name.endsWith(".avd"))) {
    const d = `${avd}/snapshots`
    if (isDir(d) && (await staleBuild(d))) await report(d, tilde(d), "cold boot recreates it")
  }
  await report(`${HOME}/.android/cache`, "android sdk temp cache")
  // what an interrupted SDK install left behind
  const sdkTemp = realOr(`${sdk}/.temp`)
  const installs = sdkTemp === "" ? [] : children(sdkTemp, visible).filter((d) => isDir(d) && mtime(d) <= M.ms)
  if (installs.length > 0) {
    const idle = await idleFilter(installs, M, sdkTemp, 1)
    const size = await kbMany(idle)
    if (size >= 1024) plan(size, "sdk install leftovers", `${idle.length} untouched ${options.days}d`, { type: "rm_list", paths: idle, marker: M.path }, sdkTemp)
  }
  // NDK versions no project pins. AGP downloads a missing NDK on the next
  // build, so the newest one stays as a fallback.
  if (isDir(`${sdk}/ndk`) && referenced.size > 0) {
    const pinned = new Set<string>()
    for (const path of projFiles) {
      for (const match of readText(path).matchAll(/[0-9]+\.[0-9]+\.[0-9]{7,}/g)) pinned.add(match[0])
    }
    const ndks = children(`${sdk}/ndk`, digits)
    const newest = newestDir(ndks)
    for (const d of ndks) {
      if (!isDir(d) || d === newest || pinned.has(base(d))) continue
      if (await stale(d)) await report(d, `ndk ${base(d)}`, `no project pins it, newest is ${base(newest)}`)
    }
  }

  section("toolchains")
  await report(`${HOME}/Library/Developer/Xcode/DerivedData`, "Xcode DerivedData")
  await report(`${HOME}/.lldb/module_cache`, "LLDB module cache")
  for (const d of children(`${HOME}/Library/Developer/Xcode/iOS DeviceSupport`, visible)) {
    if (isDir(d) && (await staleBuild(d))) await report(d, `Xcode device support ${base(d)}`)
  }
  await report(`${HOME}/Library/Developer/CoreSimulator/Caches`, "CoreSimulator caches")
  await report(`${HOME}/.npm/_cacache`, "npm cache")
  // one folder per package npx ever ran, npx downloads a missing one again
  const npx = realOr(`${HOME}/.npm/_npx`)
  const npxDirs = npx === "" ? [] : children(npx, visible).filter((d) => isDir(d) && mtime(d) <= M.ms)
  if (npxDirs.length > 0) {
    const idle = await idleFilter(npxDirs, M, npx, 1)
    const size = await kbMany(idle)
    if (size >= 1024) plan(size, "npx packages", `${idle.length} untouched ${options.days}d`, { type: "rm_list", paths: idle, marker: M.path }, npx)
  }
  await report(`${HOME}/.bun/install/cache`, "bun install cache")
  await report(`${HOME}/go/pkg/mod/cache/download`, "go module downloads")
  await report(`${HOME}/.cargo/registry/cache`, "cargo registry cache")

  section("ide caches")
  // caches left behind by IDE versions a newer install replaced
  for (const [dir, prefix] of [["Google", "AndroidStudio"], ["JetBrains", "IntelliJIdea"]]) {
    const caches = children(`${HOME}/Library/Caches/${dir}`, (name) => name.startsWith(prefix!) && /^[0-9]/.test(name.slice(prefix!.length)))
    const newest = newestDir(caches)
    for (const d of caches) {
      if (isDir(d) && d !== newest) await report(d, `${base(d)} cache`, `replaced by ${base(newest)}`)
    }
  }
  // Toolbox keeps installers and the previous IDE builds for rollback
  await report(`${HOME}/Library/Caches/JetBrains/Toolbox/download`, "toolbox downloads")
  await report(`${HOME}/Library/Caches/JetBrains/Toolbox/backup`, "toolbox rollback backups")

  section("agent caches")
  const rebuilt = "an agent using it may break until it rebuilds the cache"
  await sweepCacheRoot(`${HOME}/.codex/cache`, "codex cache", rebuilt)
  const claudeCache = `${HOME}/.claude/cache`
  if (isDir(claudeCache)) {
    if (await stale(claudeCache)) await report(claudeCache, "claude cache")
    else {
      const size = await kb(claudeCache)
      if (size >= 1024) keep(size, "claude cache", `used in the last ${options.days}d`, claudeCache, { action: { type: "rm", path: claudeCache }, warning: rebuilt })
    }
  }
  await sweepCacheRoot(`${HOME}/.t3/caches`, "t3 cache", rebuilt)
  await scanTranscripts()
  await scanAntigravity()
  await reportFiles(`${HOME}/.local/share/opencode/log`, "opencode logs")
  const ocSnapshots = `${HOME}/.local/share/opencode/snapshot`
  if (isDir(ocSnapshots)) {
    keep(await kb(ocSnapshots), "opencode snapshots", "used for revert", ocSnapshots, {
      action: { type: "rm", path: ocSnapshots },
      warning: "opencode can no longer revert past sessions",
    })
  }
  const packages = `${HOME}/.codex/packages`
  if (isDir(packages)) {
    keep(await kb(packages), "codex packages", "installed runtime", packages, {
      action: { type: "rm", path: packages },
      warning: "codex has to download its runtime again before it works",
    })
  }

  section("worktrees")
  if (wtRows.length === 0) {
    note("no worktrees found")
  } else {
    defer("worktrees", async () => {
      const sizes = await ordered(wtRows, 4, async (row) => (row.removable || row.force ? kbWide(row.path) : 0))
      return () => {
        wtRows.forEach((row, i) => {
          const size = sizes[i] ?? 0
          if (going(row)) {
            plan(size, tilde(row.path), row.why + (row.lost ? `, also removes ${row.lost}` : ""), { type: "worktree", main: row.main, path: row.path }, row.path)
          } else {
            const force = row.force
              ? { action: { type: "worktree" as const, main: row.main, path: row.path, force: row.force.drop, save: row.force.save }, warning: row.force.warning, lost: row.lost }
              : undefined
            keep(size, tilde(row.path), row.why + (row.removable ? ", sweep --worktrees" : ""), row.path, force)
          }
        })
      }
    })
  }

  section("run these yourself")
  if (isDir(`${HOME}/Library/Caches/Homebrew`)) {
    cmd(await kb(`${HOME}/Library/Caches/Homebrew`), "homebrew downloads", "brew cleanup --prune=all -s", ["brew", "cleanup", "--prune=all", "-s"])
  }
  // these stores drop only what nothing uses, so they show no size
  if (isDir(`${HOME}/Library/pnpm/store`) && (await run("pnpm", ["--version"])).code === 0) {
    cmd(0, "pnpm packages no project uses", "pnpm store prune", ["pnpm", "store", "prune"])
  }
  if (isDir(`${HOME}/.cache/uv`) && (await run("uv", ["--version"])).code === 0) {
    cmd(0, "unused uv cache entries", "uv cache prune", ["uv", "cache", "prune"])
  }
  const history = `${HOME}/.cache/hyperframes/history`
  // one folder per project. When the project itself is gone this may be its only copy,
  // so those get their own row. Projects in temp folders count as throwaway.
  const versions: string[] = []
  const orphans: string[] = []
  const names = new Map<string, string>()
  for (const d of children(history, visible).filter(isDir)) {
    const match = /"dir":\s*"([^"]+)"/.exec(readText(`${d}/project.json`))
    const project = match ? match[1]! : ""
    if (project !== "" && (isDir(project) || /^\/(private|tmp|var)\//.test(project))) versions.push(d)
    else orphans.push(d)
    names.set(d, project === "" ? base(d) : `${base(parent(project))}/${base(project)}`)
  }
  const HISTORY = marker("history-marker", now)
  if (versions.length > 0) {
    keep(await kbMany(versions), "hyperframes history", `older versions of ${versions.length} projects`, history, {
      action: { type: "rm_list", paths: versions, marker: HISTORY.path },
      warning: "hyperframes can no longer go back to older versions of a project",
    })
  }
  const gone = (size: number, label: string, paths: string[], detail: string) => {
    keep(size, label, `${paths.length} moved or gone, maybe the only copy`, detail, {
      action: { type: "rm_list", paths, marker: HISTORY.path },
      warning: "this may be the only copy of the video project",
    })
  }
  const orphanSizes = await kbEach(orphans)
  const isBig = (d: string) => (orphanSizes.get(d) ?? 0) >= Math.min(BIG_SESSION, 102400)
  for (const d of orphans.filter(isBig)) gone(orphanSizes.get(d) ?? 0, `hyperframes project ${names.get(d) ?? ""}`, [d], d)
  const small = orphans.filter((d) => !isBig(d))
  if (small.length > 0) gone(small.reduce((sum, d) => sum + (orphanSizes.get(d) ?? 0), 0), "other hyperframes projects", small, "")
  const heavy = [".cache/huggingface", ".cache/whisper", ".cache/torch", ".cache/lm-studio", ".ollama/models", "Library/Caches/ms-playwright", "Library/Caches/puppeteer"]
  for (const rel of heavy) {
    const d = `${HOME}/${rel}`
    if (isDir(d)) keep(await kb(d), tilde(d), "expensive to download again", d)
  }
  if ((await run("docker", ["--version"])).code !== 127) {
    cmd(0, "docker images and volumes", "docker system prune -af --volumes", ["docker", "system", "prune", "-af", "--volumes"])
  }
  const byHand = [
    ["Library/Application Support/MobileSync/Backup", "iOS backups"],
    ["Library/Containers/com.apple.mail/Data/Library/Mail Downloads", "Mail downloads"],
    ["Library/Developer/Xcode/Archives", "Xcode archives"],
  ]
  for (const [rel, label] of byHand) {
    const d = `${HOME}/${rel}`
    if (isDir(d)) keep(await kb(d), label!, "check by hand", d)
  }
  const snapshots = lines((await run("tmutil", ["listlocalsnapshots", "/"])).out).filter((line) => line.startsWith("com.apple")).length
  if (snapshots > 0) {
    cmd(0, `Time Machine local snapshots (${snapshots})`, "sudo tmutil deletelocalsnapshots /", ["sudo", "tmutil", "deletelocalsnapshots", "/"])
  }
  const sims = lines((await run("xcrun", ["simctl", "list", "devices", "unavailable"])).out).filter((line) => line.startsWith("    ")).length
  if (sims > 0) {
    cmd(0, `unavailable simulators (${sims})`, "xcrun simctl delete unavailable", ["xcrun", "simctl", "delete", "unavailable"])
  }
  for (const line of lines((await run("xcrun", ["simctl", "list", "devices", "available"])).out)) {
    const match = /^\s+(.+) \(([0-9A-F-]{36})\) \(Shutdown\)/.exec(line)
    if (!match) continue
    const size = await kb(`${HOME}/Library/Developer/CoreSimulator/Devices/${match[2]!}`)
    if (size < 512000) continue
    cmd(size, `simulator ${match[1]!}, apps and data`, `xcrun simctl erase ${match[2]!}`, ["xcrun", "simctl", "erase", match[2]!])
  }
  if (isDir("/Library/Caches")) {
    const size = await kb("/Library/Caches")
    if (size >= 102400) {
      const shown = `sudo find /Library/Caches -mindepth 1 -maxdepth 1 -mtime +${options.days} -exec rm -rf {} +`
      cmd(size, "system caches", shown, ["sudo", "find", "/Library/Caches", "-mindepth", "1", "-maxdepth", "1", "-mtime", `+${options.days}`, "-exec", "rm", "-rf", "{}", "+"])
    }
  }
  const images = `${sdk}/system-images`
  if (isDir(images)) {
    const configs = [
      ...children(`${HOME}/.android/avd`, (name) => name.endsWith(".avd")),
      ...children(`${HOME}/.android/avd/gradle-managed`, (name) => name.endsWith(".avd")),
    ].map((avd) => readText(`${avd}/config.ini`))
    for (const api of children(images, visible)) {
      for (const tag of children(api, visible)) {
        for (const img of children(tag, visible)) {
          if (!isDir(img)) continue
          const rel = img.slice(images.length + 1)
          if (configs.some((config) => config.includes(rel))) continue
          const size = await kb(img)
          if (size < 1024) continue
          const pkg = `system-images;${rel.split("/").join(";")}`
          cmd(size, `system image ${rel}`, `sdkmanager --uninstall "${pkg}"`, ["sdkmanager", "--uninstall", pkg])
        }
      }
    }
  }
  const mounts = (await run("mount", [])).out
  for (const vol of children("/Volumes", visible)) {
    if (!mounts.split("\n").some((line) => line.includes(`on ${vol} (`) && line.includes("read-only"))) continue
    cmd(await kb(vol), `mounted image ${base(vol)}`, `hdiutil detach "${vol}"`, ["hdiutil", "detach", vol])
  }

  store.status = "the biggest folders"
  store.changed()
  await pool(later, 3, async ({ name, measure }) => {
    const add = await measure()
    cur = name
    add()
    store.open.delete(name)
    store.changed()
  })

  store.status = ""
  store.scanning = false
  store.changed()
}
