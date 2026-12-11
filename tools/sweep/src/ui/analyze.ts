// The analyze tab: walk folders sorted by size, send picks to the Trash.
import type { Frame, Key, Rect, StyleInput } from "tui"
import { trash } from "../apply.ts"
import { ago, base, fmtKb, HOME, HOME_REAL, kb, logAction, parent, realOr, run, tilde } from "../sys.ts"
import type { Context, Screen } from "./app.ts"
import { barText } from "./checklist.ts"
import { CONFIRM_HELP, confirmKey, createConfirm, drawModal, fit, fitLeft, isChar, moveKey, pad, padStart, scrollTo, spans, spinner, style } from "./common.ts"

interface Entry {
  path: string
  name: string
  dir: boolean
  link: boolean
  /** Files know their size at once; folders get it from du. */
  kb: number
  mtime: number
}

interface Level {
  path: string
  entries: Entry[]
  // until find answers; a folder of 200k files takes seconds
  loading: boolean
  // the sorted rows and totals, kept until a size or the sort changes
  view: LevelView | null
  viewVersion: number
  cursor: number
  // the entry the cursor is on, so it stays put while sizes arrive and the order changes
  anchor: string
  top: number
}

// never trashed: home, its standard folders, and the system
// HOME and its real path both: analyze walks real paths, and HOME may go through a symlink
const HOMES = [...new Set([HOME, HOME_REAL].filter((home) => home !== ""))]
const PROTECTED = new Set<string>([
  "/", ...HOMES, "/System", "/Library", "/Applications", "/Users", "/usr", "/bin", "/sbin", "/private", "/opt",
  "/Volumes", "/etc", "/var", "/tmp", "/cores", "/dev",
  ...["Library", "Documents", "Desktop", "Downloads", "Pictures", "Music", "Movies", "Applications", "Public", ".ssh", ".Trash", ".config", ".local", ".gnupg"].flatMap((name) => HOMES.map((home) => `${home}/${name}`)),
])

function protectedPath(path: string): boolean {
  if (PROTECTED.has(path)) return true
  return path.startsWith("/System/") || HOMES.some((home) => path.startsWith(`${home}/.Trash/`))
}

interface LevelView {
  order: Entry[]
  known: number
  waiting: number
  biggest: number
}

function newLevel(path: string): Level {
  const level: Level = { path, entries: [], loading: true, view: null, viewVersion: -1, cursor: 0, anchor: "", top: 0 }
  return level
}

/**
 * A folder's entries with type, size and age. One find and stat in the background: lstat from
 * here costs ~60µs a call, so a 200k-file cache folder would hold the screen for 13s.
 */
async function readEntries(path: string): Promise<Entry[]> {
  const { out } = await run("find", [path, "-mindepth", "1", "-maxdepth", "1", "-exec", "stat", "-f", "%HT\t%b\t%m\t%N", "{}", "+"])
  const prefix = path === "/" ? "/" : path + "/"
  const entries: Entry[] = []
  for (const line of out.split("\n")) {
    const a = line.indexOf("\t")
    const b = line.indexOf("\t", a + 1)
    const c = line.indexOf("\t", b + 1)
    if (a < 0 || b < 0 || c < 0) continue
    const full = line.slice(c + 1)
    const name = full.slice(prefix.length)
    // a newline in a name splits its line: skip the pieces
    if (!full.startsWith(prefix) || name === "" || name.includes("/")) continue
    const type = line.slice(0, a)
    const dir = type === "Directory"
    const entry: Entry = {
      path: full,
      name,
      dir,
      link: type === "Symbolic Link",
      kb: dir ? -1 : Math.round((parseInt(line.slice(a + 1, b), 10) || 0) / 2),
      mtime: (parseInt(line.slice(b + 1, c), 10) || 0) * 1000,
    }
    entries.push(entry)
  }
  return entries
}

const byName = (a: Entry, b: Entry) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

export function createAnalyze(ctx: Context, start: string): Screen {
  const sizes = new Map<string, number>()
  const queue: string[] = []
  const queued = new Set<string>()
  let workers = 0
  // bumped whenever a size, a folder's entries or the sort change: cached views go stale
  let version = 0
  let stack: Level[] = []
  const marked = new Set<string>()
  let bySize = true
  let confirming = false
  let confirm = createConfirm()
  let trashing = false
  let message = ""
  let page = 10

  const level = () => stack[stack.length - 1]!

  const sizeOf = (entry: Entry) => (entry.dir ? (sizes.get(entry.path) ?? -1) : entry.kb)

  // sorting is cheap once, but the view asks several times a frame and spins at 60fps
  const viewOf = (lvl: Level): LevelView => {
    if (lvl.view !== null && lvl.viewVersion === version) return lvl.view
    const order = [...lvl.entries]
    if (bySize) order.sort((a, b) => sizeOf(b) - sizeOf(a) || byName(a, b))
    else order.sort(byName)
    let known = 0
    let waiting = 0
    let biggest = 1
    for (const entry of order) {
      const size = sizeOf(entry)
      if (size > 0) known += size
      if (size > biggest) biggest = size
      if (size < 0 && entry.dir && !entry.link) waiting++
    }
    const view: LevelView = { order, known, waiting, biggest }
    lvl.view = view
    lvl.viewVersion = version
    return view
  }

  const sorted = (lvl: Level) => viewOf(lvl).order

  const work = async () => {
    workers++
    while (queue.length > 0) {
      const path = queue.shift()!
      queued.delete(path)
      if (sizes.has(path)) continue
      sizes.set(path, await kb(path))
      version++
      ctx.redraw()
    }
    workers--
    ctx.redraw()
  }

  // newest requests go first: the folder on screen sizes before the ones left behind
  const enqueue = (paths: string[]) => {
    const todo = paths.filter((path) => !sizes.has(path) && !queued.has(path))
    for (const path of todo) queued.add(path)
    queue.unshift(...todo)
    while (workers < 6 && queue.length > 0) void work()
  }

  const load = async (lvl: Level, fresh: boolean) => {
    lvl.loading = true
    const entries = await readEntries(lvl.path)
    if (fresh) {
      for (const entry of entries) sizes.delete(entry.path)
    }
    lvl.entries = entries
    lvl.loading = false
    version++
    enqueue(entries.filter((entry) => entry.dir && !entry.link).map((entry) => entry.path))
    ctx.redraw()
  }

  const open = (path: string, cursorName = "") => {
    const lvl = newLevel(path)
    stack.push(lvl)
    if (cursorName !== "") lvl.anchor = path === "/" ? `/${cursorName}` : `${path}/${cursorName}`
    void load(lvl, false)
  }

  const sync = (lvl: Level, entries: Entry[]) => {
    // until you move, the cursor stays on the top row: the biggest entry once sizes are in
    const at = lvl.anchor === "" ? -1 : entries.findIndex((entry) => entry.path === lvl.anchor)
    if (at >= 0) lvl.cursor = at
    lvl.cursor = Math.max(0, Math.min(entries.length - 1, lvl.cursor))
  }

  const current = (): Entry | null => {
    if (stack.length === 0) return null
    const entries = sorted(level())
    sync(level(), entries)
    return entries[level().cursor] ?? null
  }

  const moveTo = (lvl: Level, index: number) => {
    lvl.cursor = index
    lvl.anchor = sorted(lvl)[index]?.path ?? ""
  }

  const up = () => {
    if (stack.length > 1) {
      stack.pop()
      return
    }
    const path = level().path
    if (path === "/") return
    stack = []
    open(parent(path), base(path))
  }

  const picks = (): Entry[] => {
    if (marked.size > 0) return level().entries.filter((entry) => marked.has(entry.path))
    const entry = current()
    return entry ? [entry] : []
  }

  const doTrash = async () => {
    const targets = picks()
    confirming = false
    trashing = true
    let freed = 0
    let failed = 0
    for (const entry of targets) {
      const ok = await trash(entry.path)
      const size = Math.max(0, sizeOf(entry))
      logAction("analyze", ok, size, tilde(entry.path), entry.path)
      if (ok) {
        freed += size
        marked.delete(entry.path)
        for (const lvl of stack) lvl.entries = lvl.entries.filter((e) => e.path !== entry.path)
        version++
        // every folder above it shrank
        const stale: string[] = []
        for (const lvl of stack) {
          for (const e of lvl.entries) {
            if (entry.path.startsWith(e.path + "/")) {
              sizes.delete(e.path)
              stale.push(e.path)
            }
          }
        }
        enqueue(stale)
      } else {
        failed++
      }
      ctx.redraw()
    }
    trashing = false
    message = `moved ${fmtKb(freed) || "0"} to the Trash${failed > 0 ? `, ${failed} failed` : ""}. Empty the Trash to free the space`
    ctx.log(`analyze: moved ${fmtKb(freed) || "0"} to the Trash (${targets.length - failed} items)`)
    ctx.refreshFree()
    ctx.redraw()
  }

  const keys = (key: Key): boolean => {
    if (trashing || stack.length === 0) return true
    if (confirming) {
      const answer = confirmKey(confirm, key)
      if (answer === true) void doTrash()
      else if (answer === false) confirming = false
      return true
    }
    message = ""
    const lvl = level()
    const count = lvl.entries.length
    const entry = current()
    const next = moveKey(key, lvl.cursor, count, page)
    if (next !== null) {
      moveTo(lvl, next)
      return true
    }
    if (key.name === "enter" || key.name === "right" || isChar(key, "l")) {
      if (entry?.dir && !entry.link) open(entry.path)
      else if (entry) message = entry.link ? "a link: o reveals it in Finder" : "a file: space marks it, d trashes it"
      return true
    }
    if (key.name === "left" || key.name === "backspace" || isChar(key, "h")) {
      up()
      return true
    }
    if (key.name === "char" && key.text === " ") {
      if (entry) {
        if (marked.has(entry.path)) marked.delete(entry.path)
        else marked.add(entry.path)
        moveTo(lvl, Math.min(count - 1, lvl.cursor + 1))
      }
      return true
    }
    if (isChar(key, "d", "x") || key.name === "delete") {
      const targets = picks()
      const blocked = targets.filter((e) => protectedPath(e.path) || protectedPath(realOr(e.path)))
      if (targets.length === 0) message = "nothing to trash"
      else if (blocked.length > 0) message = `${tilde(blocked[0]!.path)} is protected`
      else {
        confirming = true
        confirm = createConfirm()
      }
      return true
    }
    if (isChar(key, "o")) {
      if (entry) void run("open", ["-R", entry.path])
      return true
    }
    if (isChar(key, "s")) {
      bySize = !bySize
      version++
      return true
    }
    if (isChar(key, "r")) {
      if (!lvl.loading) void load(lvl, true)
      return true
    }
    if (isChar(key, "~")) {
      stack = []
      open(HOME)
      return true
    }
    return false
  }

  const view = (frame: Frame, rect: Rect) => {
    if (stack.length === 0) return
    const lvl = level()
    const { order: entries, known, waiting, biggest } = viewOf(lvl)
    const head: [string, StyleInput][] = [[fitLeft(tilde(lvl.path), Math.max(10, rect.columns - 40)), style.bold], [`  ${fmtKb(known) || "0"}`, style.greenBold]]
    if (lvl.loading) head.push([`  ${spinner(frame)} reading the folder`, style.accent])
    else if (waiting > 0) head.push([`  ${spinner(frame)} sizing ${waiting}`, style.accent])
    if (marked.size > 0) {
      const size = level().entries.filter((e) => marked.has(e.path)).reduce((sum, e) => sum + Math.max(0, sizeOf(e)), 0)
      head.push([`  ${marked.size} marked, ${fmtKb(size) || "0"}`, style.yellow])
    }
    if (!bySize) head.push(["  by name", style.dim])
    spans(frame, rect, rect.y, head, false)

    const body: Rect = { x: rect.x, y: rect.y + 2, columns: rect.columns, rows: Math.max(1, rect.rows - 2) }
    page = Math.max(1, body.rows - 1)
    if (entries.length === 0 && !lvl.loading) {
      spans(frame, body, body.y, [["empty, or no permission to read it", style.dim]], false)
    }
    sync(lvl, entries)
    lvl.top = scrollTo(lvl.cursor, lvl.top, body.rows)
    lvl.top = Math.max(0, Math.min(lvl.top, entries.length - body.rows))
    const nameWidth = Math.max(12, body.columns - 36)
    for (let i = 0; i < body.rows; i++) {
      const entry = entries[lvl.top + i]
      if (!entry) break
      const cursor = lvl.top + i === lvl.cursor
      const size = sizeOf(entry)
      const mark: [string, StyleInput] = marked.has(entry.path) ? ["●", style.yellow] : [" ", {}]
      const name = entry.name + (entry.link ? " →" : entry.dir ? "/" : "")
      const parts: [string, StyleInput][] = [
        [` ${mark[0]} `, mark[1]],
        [padStart(size < 0 ? (entry.dir ? spinner(frame) : "") : fmtKb(size) || "0K", 6), size >= 1048576 ? style.yellow : {}],
        [" " + barText(size < 0 ? 0 : size / biggest, 10) + "  ", style.green],
        [pad(fit(name, nameWidth), nameWidth), entry.dir ? style.bold : {}],
        ["  " + ago(entry.mtime), style.dim],
      ]
      spans(frame, body, body.y + i, parts, cursor)
    }
    if (entries.length > body.rows) {
      const label = ` ${lvl.top + 1}-${Math.min(entries.length, lvl.top + body.rows)} of ${entries.length} `
      spans(frame, { ...rect, x: rect.x + rect.columns - label.length, columns: label.length }, rect.y + 1, [[label, style.dim]], false)
    }
    if (confirming) {
      const targets = picks()
      const size = targets.reduce((sum, e) => sum + Math.max(0, sizeOf(e)), 0)
      const lines: [string, StyleInput][] = [[`${targets.length} items, ${fmtKb(size) || "0"}, move to the Trash`, style.bold]]
      for (const e of targets.slice(0, 6)) lines.push([`  ${tilde(e.path)}`, style.dim])
      if (targets.length > 6) lines.push([`  and ${targets.length - 6} more`, style.dim])
      drawModal(frame, { title: "Trash these?", lines, confirm, yes: "Trash" })
    }
  }

  const screen: Screen = {
    start: () => open(realOr(start) || start),
    view,
    keys,
    help: () => (confirming ? CONFIRM_HELP : "↑↓ move · enter open · ← up · space mark · d trash · o reveal · s sort · r refresh · ~ home"),
    detail: () => {
      if (trashing) return "moving to the Trash…"
      if (message !== "") return message
      const entry = current()
      return entry ? tilde(entry.path) : ""
    },
    busy: () => trashing,
    capturing: () => confirming,
  }
  return screen
}
