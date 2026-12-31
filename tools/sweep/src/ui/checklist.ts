// A sectioned checklist over a store: the clean, uninstall and optimize screens.
import { drawMeter, type Frame, type Key, type Rect, type StyleInput } from "tui"
import { applyQuiet, createOutcome, type Outcome, summary } from "../apply.ts"
import { forceable, forceItem, type Item, needsTty, pickable, sectionKb, selectedItems, type Store, unforce } from "../model.ts"
import { fmtKb, freeKb, run } from "../sys.ts"
import { CONFIRM_HELP, type Confirm, confirmKey, createConfirm, drawModal, fitLeft, isChar, moveKey, pad, padStart, scrollTo, spans, spinner, style } from "./common.ts"

export interface ChecklistOptions {
  /** The history log's name for removals made here. */
  screen: string
  /** "delete" removes for good, "trash" moves to the Trash, "run" runs commands. */
  verb: "delete" | "trash" | "run"
  empty: string
  /** Hands commands that need the terminal over, after the screen closes. */
  runOnTerminal: (items: Item[]) => void
  /** Adds a line to what is printed when sweep exits. */
  log: (line: string) => void
  redraw: () => void
  /** Called before anything is removed, e.g. to quit an app first. */
  before?: (items: Item[]) => Promise<void>
  /** Esc with nothing else to close. */
  back?: () => void
  rescan?: () => void
  /** Free space on the disk now, in K, so the confirm can say what is left after. Only for removals that free space right away. */
  free?: () => number
}

interface Row {
  section: string
  item: Item | null
}

export interface Checklist {
  store: Store
  options: ChecklistOptions
  cursorKey: string
  cursor: number
  top: number
  collapsed: Set<string>
  filter: string
  filtering: boolean
  bySize: boolean
  confirming: boolean
  /** The Yes/No focus of whichever box is open. */
  confirm: Confirm
  /** The kept row whose force confirm is open. */
  forcing: Item | null
  applying: boolean
  message: string
  outcome: Outcome | null
  // how many rows the running cleanup started with, for its progress
  applyTotal: number
  done: string
  page: number
}

export function createChecklist(store: Store, options: ChecklistOptions): Checklist {
  const list: Checklist = {
    store,
    options,
    cursorKey: "",
    cursor: 0,
    top: 0,
    collapsed: new Set<string>(),
    filter: "",
    filtering: false,
    bySize: false,
    confirming: false,
    confirm: createConfirm(),
    forcing: null,
    applying: false,
    message: "",
    outcome: null,
    applyTotal: 0,
    done: "",
    page: 10,
  }
  return list
}

const keyOf = (row: Row) => (row.item ? `i:${row.item.id}` : `s:${row.section}`)

function matches(item: Item, filter: string): boolean {
  if (filter === "") return true
  const needle = filter.toLowerCase()
  return [item.label, item.reason, item.detail, item.section].some((value) => value.toLowerCase().includes(needle))
}

function buildRows(list: Checklist): Row[] {
  const rows: Row[] = []
  for (const section of list.store.sections) {
    let items = list.store.items.filter((item) => item.section === section && matches(item, list.filter))
    if (items.length === 0) continue
    rows.push({ section, item: null })
    if (list.collapsed.has(section)) continue
    if (list.bySize) items = [...items].sort((a, b) => (a.kind === "note" ? 1 : 0) - (b.kind === "note" ? 1 : 0) || b.kb - a.kb)
    for (const item of items) rows.push({ section, item })
  }
  return rows
}

function sectionItems(list: Checklist, section: string): Item[] {
  return list.store.items.filter((item) => item.section === section && pickable(item) && matches(item, list.filter))
}

function toggleGroup(items: Item[]) {
  // removable rows first: a header never picks commands next to them
  const dels = items.filter((item) => item.kind === "del")
  const group = dels.length > 0 ? dels : items
  // forced rows are only picked one at a time, through their confirm
  const on = group.some((item) => !item.selected && !item.force)
  for (const item of group) {
    if (item.force) {
      if (!on) unforce(item)
    } else {
      item.selected = on
    }
  }
}

function currentRow(list: Checklist, rows: Row[]): Row | null {
  return rows[list.cursor] ?? null
}

/** What the confirm box says will happen. */
function confirmLines(list: Checklist, picked: Item[]): [string, StyleInput][] {
  const quiet = picked.filter((item) => !needsTty(item))
  const loud = picked.filter(needsTty)
  const size = quiet.reduce((sum, item) => sum + (item.kind === "del" ? item.kb : 0), 0)
  const out: [string, StyleInput][] = []
  if (quiet.length > 0) {
    const how = list.options.verb === "trash" ? "move to the Trash" : "delete for good"
    out.push([`${quiet.length} items, ${fmtKb(size) || "0"}, ${how}`, style.bold])
  }
  if (loud.length > 0) {
    out.push([`${loud.length} commands run on the terminal after this screen closes:`, style.bold])
    for (const item of loud.slice(0, 6)) out.push([`  $ ${item.reason}`, style.accent])
    if (loud.length > 6) out.push([`  and ${loud.length - 6} more`, style.dim])
  }
  const forced = picked.filter((item) => item.force)
  if (forced.length > 0) out.push([`${forced.length} of them kept rows you forced`, style.yellow])
  const free = list.options.free?.() ?? -1
  if (free > 0 && size > 0) out.push([`free space ${fmtKb(free)} now, about ${fmtKb(free + size)} after`, style.green])
  return out
}

/** What the force confirm says the row costs. */
function forceLines(item: Item): [string, StyleInput][] {
  const out: [string, StyleInput][] = [
    [`${item.label}${item.kb > 0 ? `  ${fmtKb(item.kb)}` : ""}`, style.bold],
    [`kept because: ${item.force?.reason ?? item.reason}`, style.dim],
    [`if it goes, ${item.force?.warning ?? ""}`, style.redBold],
  ]
  if (item.force?.lost) out.push([`git ignores these, so they are lost: ${item.force.lost}`, style.redBold])
  return out
}

async function apply(list: Checklist) {
  const picked = selectedItems(list.store)
  list.confirming = false
  list.applying = true
  list.message = ""
  const before = await freeKb()
  // a fresh outcome per run: its freed total sits next to this run's df delta
  const outcome = createOutcome()
  list.outcome = outcome
  list.applyTotal = picked.filter((item) => !needsTty(item)).length
  if (list.options.before) await list.options.before(picked)
  await applyQuiet(list.options.screen, picked.filter((item) => !needsTty(item)), outcome, list.options.redraw)
  list.applying = false
  const line = await summary(outcome, before)
  list.done = line
  list.options.log(`${list.options.screen}: ${line}`)
  for (const item of picked) {
    if (item.state === "done" || item.state === "failed") {
      list.options.log(`  ${item.state === "done" ? "✓" : "✗"} ${padStart(fmtKb(item.kb), 6)}  ${item.label}`)
    }
  }
  const loud = picked.filter(needsTty)
  if (loud.length > 0) {
    list.options.runOnTerminal(loud)
    return
  }
  list.options.redraw()
}

export function checklistBusy(list: Checklist): boolean {
  return list.applying
}

/** Whether the screen takes plain characters (so 1-4 don't switch tabs). */
export function checklistCapturing(list: Checklist): boolean {
  return list.filtering || list.confirming || list.forcing !== null
}

export function checklistKeys(list: Checklist, key: Key): boolean {
  if (list.applying) {
    list.message = "wait for this to finish"
    return true
  }
  if (list.confirming) {
    const answer = confirmKey(list.confirm, key)
    if (answer === true) void apply(list)
    else if (answer === false) list.confirming = false
    return true
  }
  if (list.forcing) {
    const answer = confirmKey(list.confirm, key)
    if (answer === true) forceItem(list.forcing)
    if (answer !== null) list.forcing = null
    return true
  }
  if (list.filtering) {
    if (key.name === "escape") {
      list.filter = ""
      list.filtering = false
    } else if (key.name === "enter") {
      list.filtering = false
    } else if (key.name === "backspace") {
      list.filter = list.filter.slice(0, -1)
    } else if (key.name === "char" && !key.ctrl) {
      list.filter += key.text
    } else if (key.name === "paste") {
      list.filter += key.text.replace(/\s+/g, " ")
    } else {
      return moveCursor(list, key)
    }
    list.cursor = 0
    list.top = 0
    return true
  }
  list.message = ""
  const rows = buildRows(list)
  const row = currentRow(list, rows)
  if (moveCursor(list, key)) return true
  if (key.name === "char" && key.text === " ") {
    if (row?.item) {
      if (forceable(row.item)) {
        // the cursor stays on the row the confirm is about
        list.forcing = row.item
        list.confirm = createConfirm()
        return true
      }
      if (row.item.force && row.item.kind === "del") unforce(row.item)
      else if (pickable(row.item)) row.item.selected = !row.item.selected
      else list.message = row.item.kind === "keep" ? "kept rows are only shown" : ""
      list.cursor = Math.min(rows.length - 1, list.cursor + 1)
      list.cursorKey = keyOf(rows[list.cursor]!)
    } else if (row) {
      toggleGroup(sectionItems(list, row.section))
    }
    return true
  }
  if (isChar(key, "a", "A")) {
    toggleGroup(list.store.items.filter((item) => pickable(item) && item.kind === "del" && matches(item, list.filter)))
    return true
  }
  if (key.name === "left" || isChar(key, "h")) {
    if (row) {
      list.collapsed.add(row.section)
      list.cursorKey = `s:${row.section}`
    }
    return true
  }
  if (key.name === "right" || isChar(key, "l")) {
    if (row) list.collapsed.delete(row.section)
    return true
  }
  if (isChar(key, "z")) {
    const all = list.store.sections.every((section) => list.collapsed.has(section))
    for (const section of list.store.sections) {
      if (all) list.collapsed.delete(section)
      else list.collapsed.add(section)
    }
    if (row) list.cursorKey = `s:${row.section}`
    return true
  }
  if (isChar(key, "/")) {
    list.filtering = true
    return true
  }
  if (isChar(key, "s")) {
    list.bySize = !list.bySize
    return true
  }
  if (isChar(key, "o")) {
    const action = row?.item?.action
    const path = action && "path" in action ? action.path : action && "dir" in action ? action.dir : ""
    if (path) void run("open", ["-R", path])
    else list.message = "nothing to reveal for this row"
    return true
  }
  if (isChar(key, "r") && list.options.rescan) {
    if (list.store.scanning) list.message = "already scanning"
    else list.options.rescan()
    return true
  }
  if (key.name === "enter") {
    if (list.store.scanning) {
      list.message = "wait for the scan to finish, or keep picking"
    } else if (selectedItems(list.store).length === 0) {
      list.message = "nothing picked: space picks a row"
    } else {
      list.confirming = true
      list.confirm = createConfirm()
    }
    return true
  }
  if ((key.name === "escape" || key.name === "backspace") && list.filter !== "") {
    list.filter = ""
    return true
  }
  if ((key.name === "escape" || key.name === "backspace") && list.options.back) {
    list.options.back()
    return true
  }
  return false
}

function moveCursor(list: Checklist, key: Key): boolean {
  const rows = buildRows(list)
  const next = moveKey(key, list.cursor, rows.length, list.page)
  if (next === null) return false
  list.cursor = next
  const row = rows[next]
  if (row) list.cursorKey = keyOf(row)
  return true
}

export function checklistHelp(list: Checklist): string {
  if (list.confirming || list.forcing) return CONFIRM_HELP
  if (list.filtering) return "type to filter · enter keep · esc clear"
  const back = list.options.back ? " · esc back" : ""
  const go = list.options.verb === "run" ? "enter run" : list.options.verb === "trash" ? "enter trash" : "enter clean"
  return `↑↓ move · space pick · a all · ←→ fold · / filter · s sort · o reveal · ${go}${back}`
}

function markOf(frame: Frame, item: Item): [string, StyleInput] {
  if (item.state === "running") return [spinner(frame), style.accentBold]
  if (item.state === "done") return ["✓", style.greenBold]
  if (item.state === "failed") return ["✗", style.redBold]
  if (item.kind === "keep") return [item.force ? "◌" : "·", style.dim]
  if (item.kind === "note") return [" ", {}]
  return item.selected ? ["●", style.greenBold] : ["○", style.dim]
}

/** The status row: what is picked, the scan, or the result. */
function drawStatus(frame: Frame, list: Checklist, rect: Rect) {
  const store = list.store
  const dels = store.items.filter((item) => item.kind === "del" && item.state !== "done")
  const total = dels.reduce((sum, item) => sum + item.kb, 0)
  const picked = selectedItems(store)
  const pickedKb = picked.reduce((sum, item) => sum + (item.kind === "del" ? item.kb : 0), 0)
  const y = rect.y
  if (list.applying) {
    const finished = list.outcome ? list.outcome.done.length : 0
    const all = list.applyTotal
    const meter = { x: rect.x, y, columns: Math.min(24, rect.columns), rows: 1 }
    drawMeter(frame, meter, all === 0 ? 1 : finished / all)
    spans(frame, { ...rect, x: rect.x + meter.columns + 2, columns: rect.columns - meter.columns - 2 }, y, [
      [`${spinner(frame)} working ${finished}/${all}`, style.accentBold],
      [`  freed ${fmtKb(list.outcome?.freed ?? 0) || "0"}`, style.dim],
    ], false)
    return
  }
  const parts: [string, StyleInput][] = []
  if (store.scanning) {
    parts.push([`${spinner(frame)} scanning ${store.status}…  `, style.accent])
  } else if (list.done !== "") {
    parts.push([`✓ ${list.done}  `, style.greenBold])
  }
  if (total > 0) {
    parts.push([`${fmtKb(pickedKb) || "0"} picked`, style.bold])
    parts.push([` of ${fmtKb(total)}`, style.dim])
    parts.push([` · ${picked.length} rows`, style.dim])
  } else if (store.items.some(pickable)) {
    parts.push([`${picked.length} picked`, style.bold])
  }
  if (list.filter !== "" || list.filtering) {
    parts.push([`  filter: ${list.filter}${list.filtering ? "▏" : ""}`, style.yellow])
  }
  if (list.bySize) parts.push(["  by size", style.dim])
  spans(frame, rect, y, parts, false)
}

export function drawChecklist(frame: Frame, list: Checklist, rect: Rect) {
  drawStatus(frame, list, { ...rect, rows: 1 })
  const body: Rect = { x: rect.x, y: rect.y + 2, columns: rect.columns, rows: Math.max(1, rect.rows - 2) }
  const rows = buildRows(list)
  if (rows.length === 0) {
    spans(frame, body, body.y, [[list.store.scanning ? "looking…" : list.options.empty, style.dim]], false)
    return
  }
  // the cursor follows its row while new rows stream in above it
  const at = rows.findIndex((row) => keyOf(row) === list.cursorKey)
  if (at >= 0) list.cursor = at
  list.cursor = Math.max(0, Math.min(rows.length - 1, list.cursor))
  list.cursorKey = keyOf(rows[list.cursor]!)
  list.page = Math.max(1, body.rows - 1)
  list.top = scrollTo(list.cursor, list.top, body.rows)
  list.top = Math.max(0, Math.min(list.top, rows.length - body.rows))

  // shared column widths
  const biggest = Math.max(1, ...list.store.items.map((item) => item.kb))
  const labelWidth = Math.min(
    Math.max(16, ...list.store.items.filter((item) => item.kind !== "note").map((item) => item.label.length)),
    Math.max(16, Math.floor(rect.columns * 0.45)),
  )
  const sized = list.store.items.some((item) => item.kb > 0)
  const bars = sized && rect.columns >= 90
  for (let i = 0; i < body.rows; i++) {
    const row = rows[list.top + i]
    if (!row) break
    const y = body.y + i
    const cursor = list.top + i === list.cursor
    if (!row.item) {
      const items = list.store.items.filter((item) => item.section === row.section)
      const pickables = items.filter(pickable)
      const on = pickables.filter((item) => item.selected).length
      const fold = list.collapsed.has(row.section) ? "▸" : "▾"
      const scanningHere = list.store.scanning && (list.store.status === row.section || list.store.open.has(row.section))
      const parts: [string, StyleInput][] = [[`${fold} ${row.section}`, style.bold]]
      if (scanningHere) parts.push([` ${spinner(frame)}`, style.accent])
      const all = sectionKb(list.store, row.section, false)
      const sel = sectionKb(list.store, row.section, true)
      if (all > 0) parts.push([`  ${fmtKb(sel) || "0"}`, style.greenBold], [` / ${fmtKb(all)}`, style.dim])
      if (pickables.length > 0) parts.push([`  ${on}/${pickables.length}`, style.dim])
      spans(frame, body, y, parts, cursor)
      continue
    }
    const item = row.item
    const [mark, markStyle] = markOf(frame, item)
    const size = padStart(fmtKb(item.kb), 6)
    const quiet = item.kind === "keep" || item.kind === "note" || item.state === "done"
    const parts: [string, StyleInput][] = [["  " + mark + " ", markStyle]]
    if (item.kind === "note") {
      parts.push([`        ${item.label}${item.reason ? "  " + item.reason : ""}`, { dim: true, italic: true }])
      spans(frame, body, y, parts, cursor)
      continue
    }
    if (sized) parts.push([size, quiet ? style.dim : item.kb >= 1048576 ? style.yellow : {}])
    if (bars) {
      parts.push([" ", {}])
      parts.push([barText(item.kb / biggest, 6), item.kind === "del" && !quiet ? style.green : style.dim])
    }
    parts.push(["  " + pad(fitLeft(item.label, labelWidth), labelWidth) + "  ", quiet ? style.dim : item.selected ? style.bold : {}])
    if (item.kind === "cmd") parts.push(["$ " + item.reason, style.accent])
    else if (item.kind === "keep") parts.push([`kept${item.reason ? ", " + item.reason : ""}`, style.dim])
    else parts.push([item.reason, style.dim])
    spans(frame, body, y, parts, cursor)
  }
  if (rows.length > body.rows) {
    const label = ` ${list.top + 1}-${Math.min(rows.length, list.top + body.rows)} of ${rows.length} `
    spans(frame, { ...rect, x: rect.x + rect.columns - label.length, columns: label.length }, rect.y + 1, [[label, style.dim]], false)
  }
  if (list.confirming) {
    const yes = list.options.verb === "run" ? "Run" : list.options.verb === "trash" ? "Trash" : "Delete"
    drawModal(frame, { title: list.options.verb === "run" ? "Run these?" : "Go ahead?", lines: confirmLines(list, selectedItems(list.store)), confirm: list.confirm, yes })
  }
  if (list.forcing) {
    drawModal(frame, { title: "Remove a kept row?", lines: forceLines(list.forcing), confirm: list.confirm, yes: "Pick it anyway" })
  }
}

/** What the detail line shows for the row under the cursor. */
export function checklistDetail(list: Checklist): string {
  if (list.message !== "") return list.message
  const row = buildRows(list)[list.cursor]
  if (!row) return ""
  if (!row.item) return list.collapsed.has(row.section) ? "→ opens the section · space picks all of it" : "space picks the whole section · ← folds it"
  if (forceable(row.item)) return `${row.item.detail} · space removes it anyway, after a confirm`
  return row.item.detail
}

const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"]

/** A bar `width` cells wide, filled to `share`, in eighths of a cell. */
function barText(share: number, width: number): string {
  const eighths = Math.round(Math.max(0, Math.min(1, share)) * width * 8)
  const full = Math.floor(eighths / 8)
  const bar = "█".repeat(full) + EIGHTHS[eighths % 8]!
  return pad(bar === "" && share > 0 ? "▏" : bar, width)
}

export { barText }
