// sweep: reclaim disk space, explore disk usage, uninstall apps and run maintenance.
import { type CleanOptions, defaultCleanOptions } from "./clean.ts"
import { reportClean } from "./report.ts"
import { killChildren, removeScratch } from "./sys.ts"
import { defaultTopOptions, parseSize, reportTop } from "./top.ts"
import { runUi, type Tab } from "./ui/app.ts"

const HELP = `sweep - reclaim disk space on macOS

  sweep                       open the clean tab: scan, then pick what to delete
  sweep analyze [PATH]        explore disk usage under PATH (default ~), trash picks
  sweep uninstall             remove apps with their leftovers
  sweep optimize              run maintenance tasks (DNS, Launch Services, Spotlight...)
  sweep top [PATH]            print what takes the space under PATH (default ~), biggest first

Top options (sweep top ...):
  --depth N                   levels shown below PATH (default 3)
  --min SIZE                  hide rows under SIZE, like 500M or 2G (default 1G)
  --limit N                   most rows per folder (default 10)

Clean options (sweep [clean] ...):
  --dry-run                   report only, deletes nothing (default when piped)
  --apply                     delete everything the scan lists, no questions
  --older-than N              only touch paths untouched for N days (default 14)
  --root DIR                  add a project root to scan (repeatable)
  --all                       include recent artifacts, but not worktrees
  --builds                    include recent build output and Gradle caches
  --build-cache[=N]           pick Gradle build cache entries unused for N days (default: all)
  --downloads                 include old installers from ~/Downloads
  --containers                also scan sandboxed app caches (slow)
  --sessions[=N]              pick agent session temp idle for N hours (default: 4)
  --worktrees                 with --dry-run or --apply: also remove worktrees that can go
  --only TEXT                 with --dry-run or --apply: only rows whose name or path
                              contains TEXT (repeatable)
  --kept                      with --only: also remove matching kept rows that the app
                              lets you pick after a confirm

In the app, 1-4 switch tabs. Clean and uninstall rows start picked, commands
under "run these yourself" start unpicked and run on the terminal after the
screen closes, so sudo can ask for a password. Kept rows, like recently used
build cache ranges, can still be picked after a confirm. Every confirm opens
on No. Analyze and uninstall move things to the Trash. Every removal is logged
to ~/.local/state/sweep/history.log.

Git worktrees are listed wherever they are, for every repo up to 6 folders deep
in your home folder or a --root. Clean ones whose commits are on a branch can go.
They start picked in the app, --apply leaves them unless --worktrees is passed.
Files git ignores go with a worktree, so ones no build brings back are named.
On GitHub the latest commit must be a PR head: merged or closed goes now, ready
for review after --older-than days, drafts stay. Picking a kept worktree with
changes commits them to its branch, or to a new sweep/ branch when it is on none,
then removes the checkout. To do that for one worktree without the app:
sweep --apply --kept --only NAME

$TMPDIR entries and Chrome's leftover app copies go once untouched for 4 hours
and not open in any process, Claude session temp once idle for a day, or
--sessions hours. A temp folder holding a worktree with unsaved work stays.
Recent build output is one kept row per project. Antigravity scratch files
stay too, since they can hold traces no build brings back. Pick that row once a
session is idle for --older-than days, its conversation stays.
Build output, web builds like .next, Rust target folders and Gradle transforms
included, keeps the age cutoff unless --builds is passed, so run that when no
build is in progress. A build folder with a login or key in it, or with files
git tracks, stays. Claude and Codex transcripts go after --older-than days,
at least one, and those sessions can't be resumed after.`

function fail(message: string): never {
  process.stderr.write(`sweep: ${message}\n`)
  process.exit(1)
}

function number(value: string | undefined, flag: string): number {
  if (value === undefined || !/^[0-9]+$/.test(value)) fail(`${flag} needs a number`)
  return parseInt(value, 10)
}

async function top(args: string[]): Promise<number> {
  const options = defaultTopOptions()
  let pathGiven = false
  while (args.length > 0) {
    const arg = args.shift()!
    const flag = arg.startsWith("--") && arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg
    const inline = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : undefined
    if (arg === "-h" || arg === "--help") {
      console.log(HELP)
      return 0
    } else if (flag === "--depth") {
      options.depth = Math.max(1, number(inline ?? args.shift(), "--depth"))
    } else if (flag === "--limit") {
      options.limit = Math.max(1, number(inline ?? args.shift(), "--limit"))
    } else if (flag === "--min") {
      const value = inline ?? args.shift()
      const size = parseSize(value ?? "")
      if (size < 0) fail("--min needs a size like 500M or 2G")
      options.minKb = size
    } else if (!arg.startsWith("-") && !pathGiven) {
      options.path = arg
      pathGiven = true
    } else {
      fail(`unknown option: ${arg} (try --help)`)
    }
  }
  await reportTop(options)
  return process.exitCode ?? 0
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  if (args[0] === "top") {
    args.shift()
    return top(args)
  }
  let tab: Tab = "clean"
  if (args[0] === "clean" || args[0] === "analyze" || args[0] === "uninstall" || args[0] === "optimize") {
    tab = args.shift() as Tab
  }
  const options: CleanOptions = defaultCleanOptions()
  let mode = "auto"
  let analyzePath = ""
  let worktrees = false
  while (args.length > 0) {
    const arg = args.shift()!
    if (arg === "-h" || arg === "--help") {
      console.log(HELP)
      return 0
    } else if (arg === "--apply") {
      mode = "apply"
    } else if (arg === "--dry-run") {
      mode = "dry"
    } else if (arg === "--all") {
      options.all = true
      options.days = 0
    } else if (arg === "--builds") {
      options.builds = true
    } else if (arg === "--build-cache") {
      options.buildCache = true
      options.bcDays = 0
    } else if (arg.startsWith("--build-cache=")) {
      options.buildCache = true
      options.bcDays = number(arg.slice(14), "--build-cache=")
    } else if (arg === "--downloads") {
      options.downloads = true
    } else if (arg === "--containers") {
      options.containers = true
    } else if (arg === "--sessions" || arg.startsWith("--sessions=")) {
      options.sessionHours = arg.includes("=") ? number(arg.slice(11), "--sessions=") : 4
      if (options.sessionHours < 1) fail("--sessions= needs at least 1 hour")
    } else if (arg === "--worktrees") {
      worktrees = true
    } else if (arg === "--kept") {
      options.kept = true
    } else if (arg === "--only" || arg.startsWith("--only=")) {
      const value = arg.includes("=") ? arg.slice(7) : args.shift()
      if (!value) fail("--only needs some text")
      options.only.push(value)
    } else if (arg === "--older-than" || arg.startsWith("--older-than=")) {
      const value = arg.includes("=") ? arg.slice(13) : args.shift()
      options.days = number(value, "--older-than")
      options.wtDays = options.days
    } else if (arg === "--root" || arg.startsWith("--root=")) {
      const value = arg.includes("=") ? arg.slice(7) : args.shift()
      if (!value) fail("--root needs a directory")
      options.roots.push(value)
    } else if (tab === "analyze" && !arg.startsWith("-") && analyzePath === "") {
      analyzePath = arg
    } else {
      fail(`unknown option: ${arg} (try --help)`)
    }
  }

  const terminal = process.stdin.isTTY === true && process.stdout.isTTY === true
  if (mode === "auto") mode = terminal ? "pick" : "dry"
  // the app asks before it deletes, the plain modes don't
  options.worktrees = worktrees || mode === "pick"
  if (options.kept && options.only.length === 0) fail("--kept needs --only")
  if (options.only.length > 0 && (tab !== "clean" || mode === "pick")) fail("--only needs --dry-run or --apply")
  if (tab === "clean" && mode !== "pick") {
    await reportClean(options, mode === "apply")
    return 0
  }
  if (!terminal) fail(`${tab} needs a terminal`)
  return runUi(tab, options, analyzePath)
}

let code = 1
try {
  code = await main()
} finally {
  killChildren()
  removeScratch()
}
process.exit(code)
