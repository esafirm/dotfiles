// The app: four tabs over one screen, and the terminal handoff for commands.
import { drawMeter, type Frame, type Key, type Rect, runApp, split, type StyleInput, text, widthOf } from "tui"
import { applyLoud, createOutcome, paint, summary } from "../apply.ts"
import type { CleanOptions } from "../clean.ts"
import type { Item } from "../model.ts"
import { diskKb, fmtKb, freeKb, HOME } from "../sys.ts"
import { createAnalyze } from "./analyze.ts"
import { createClean } from "./clean.ts"
import { fit, isChar, spans, style } from "./common.ts"
import { createOptimize } from "./optimize.ts"
import { createUninstall } from "./uninstall.ts"

export type Tab = "clean" | "analyze" | "uninstall" | "optimize"

export interface Screen {
  /** Runs once, the first time the tab shows. */
  start: () => void
  view: (frame: Frame, body: Rect) => void
  keys: (key: Key) => boolean
  help: () => string
  detail: () => string
  /** Work in progress that must not be left: removals. */
  busy: () => boolean
  /** Typing into a filter or answering a box, so digits and q are the screen's. */
  capturing: () => boolean
  /** What the picks would free right away, in K, for the header. */
  pickedKb?: () => number
}

export interface Context {
  redraw: () => void
  log: (line: string) => void
  /** Closes the screen, then runs the items on the terminal. */
  runOnTerminal: (screen: string, items: Item[]) => void
  refreshFree: () => void
  /** Free space on the disk, in K, -1 until df answered. */
  free: () => number
}

const TABS: { tab: Tab; label: string }[] = [
  { tab: "clean", label: "Clean" },
  { tab: "analyze", label: "Analyze" },
  { tab: "uninstall", label: "Uninstall" },
  { tab: "optimize", label: "Optimize" },
]

/** What the app needs from whatever draws it: a terminal, or a test. */
export interface Host {
  redraw: () => void
  stop: () => void
}

export interface Ui {
  view: (frame: Frame) => void
  keys: (key: Key) => boolean
  /** Shows the first tab: call once the host can draw. */
  start: () => void
  logs: string[]
  /** Commands waiting for the terminal once the screen closes. */
  pending: () => { screen: string; items: Item[] } | null
}

export function createUi(first: Tab, options: CleanOptions, analyzePath: string, host: Host): Ui {
  let active: Tab = first
  let disk = { free: -1, total: -1 }
  let notice = ""
  const started = new Set<Tab>()
  const logs: string[] = []
  let pending: { screen: string; items: Item[] } | null = null

  const ctx: Context = {
    redraw: () => host.redraw(),
    log: (line) => logs.push(line),
    runOnTerminal: (screen, items) => {
      pending = { screen, items }
      host.stop()
    },
    refreshFree: () => {
      void diskKb().then((kb) => {
        disk = kb
        host.redraw()
      })
    },
    free: () => disk.free,
  }

  const screens = new Map<Tab, Screen>()
  screens.set("clean", createClean(ctx, options))
  screens.set("analyze", createAnalyze(ctx, analyzePath || HOME))
  screens.set("uninstall", createUninstall(ctx))
  screens.set("optimize", createOptimize(ctx))

  const show = (tab: Tab) => {
    active = tab
    if (!started.has(tab)) {
      started.add(tab)
      screens.get(tab)!.start()
    }
  }

  /**
   * The disk on the right of the header: a used meter, free of total, and what is free once the
   * picks go. Parts drop from the left when the row is short.
   */
  const drawDisk = (frame: Frame, left: number, y: number, right: number, picked: number) => {
    if (disk.free <= 0) return
    const share = disk.total > 0 ? disk.free / disk.total : 1
    const look: StyleInput = share < 0.1 ? style.redBold : share < 0.2 ? { fg: 3, bold: true } : style.greenBold
    const free = `${fmtKb(disk.free)} free`
    const total = disk.total > 0 ? ` of ${fmtKb(disk.total)}` : ""
    const after = picked > 0 ? ` · ${fmtKb(disk.free + picked)} after` : ""
    const meter = disk.total > 0 ? 10 : 0
    const fits = (width: number) => right - left >= width
    const full = meter + 1 + widthOf(free + total + after)
    const parts: [string, StyleInput][] = [[free, look]]
    let withMeter = false
    if (fits(full)) {
      parts.push([total, style.dim], [after, style.green])
      withMeter = meter > 0
    } else if (fits(widthOf(free + after))) {
      parts.push([after, style.green])
    } else if (!fits(widthOf(free))) {
      return
    }
    const width = parts.reduce((sum, [value]) => sum + widthOf(value), 0) + (withMeter ? meter + 1 : 0)
    let x = right - width
    if (withMeter) {
      drawMeter(frame, { x, y, columns: meter, rows: 1 }, 1 - share, { style: look, track: style.dim })
      x += meter + 1
    }
    for (const [value, partLook] of parts) x = text(frame, x, y, value, partLook)
  }

  const view = (frame: Frame) => {
    const screen = screens.get(active)!
    const [header, , body, detail, footer] = split(frame.rect, "rows", [1, 1, -1, 1, 1])
    // header: name, tabs, free space
    let x = text(frame, 1, header!.y, "sweep", style.accentBold) + 2
    TABS.forEach(({ tab, label }, i) => {
      const look: StyleInput = tab === active ? { bold: true, inverse: true } : style.dim
      x = text(frame, x, header!.y, ` ${i + 1} ${label} `, look) + 1
    })
    drawDisk(frame, x + 2, header!.y, frame.rect.columns - 1, screen.pickedKb?.() ?? 0)
    screen.view(frame, { x: 1, y: body!.y, columns: frame.rect.columns - 2, rows: body!.rows })
    const line = notice || screen.detail()
    text(frame, 1, detail!.y, fit(line, frame.rect.columns - 2), notice ? style.yellow : style.dim)
    spans(frame, { x: 1, y: footer!.y, columns: frame.rect.columns - 2, rows: 1 }, footer!.y, [
      [screen.help(), style.dim],
      [screen.capturing() ? "" : " · 1-4 tabs · q quit", style.dim],
    ], false)
  }

  const keys = (key: Key) => {
    notice = ""
    const screen = screens.get(active)!
    if (!screen.capturing()) {
      const index = key.name === "char" && !key.ctrl && !key.alt ? "1234".indexOf(key.text) : -1
      if (index >= 0) {
        if (screen.busy()) notice = "wait for this to finish before switching tabs"
        else show(TABS[index]!.tab)
        return true
      }
      if (isChar(key, "q")) {
        if (screen.busy()) notice = "wait for this to finish"
        else host.stop()
        return true
      }
    }
    if (screen.keys(key)) return true
    if (key.name === "escape" && !screen.capturing() && !screen.busy()) {
      host.stop()
      return true
    }
    return false
  }

  const ui: Ui = {
    view,
    keys,
    start: () => {
      show(first)
      ctx.refreshFree()
      host.redraw()
    },
    logs,
    pending: () => pending,
  }
  return ui
}

export async function runUi(first: Tab, options: CleanOptions, analyzePath: string): Promise<number> {
  const handle = { redraw: () => {}, stop: () => {} }
  const ui = createUi(first, options, analyzePath, {
    redraw: () => handle.redraw(),
    stop: () => handle.stop(),
  })
  const app = runApp({ view: ui.view, keys: ui.keys, mouse: false })
  handle.redraw = app.redraw
  handle.stop = app.stop
  ui.start()
  const code = await app.done()

  for (const line of ui.logs) console.log(line.startsWith("  ") ? line : paint.bold(line))
  const handoff = ui.pending()
  if (handoff !== null) {
    console.log(paint.bold(`\nrunning ${handoff.items.length} commands`))
    const before = await freeKb()
    const outcome = createOutcome()
    applyLoud(handoff.screen, handoff.items, outcome)
    console.log("\n" + paint.bold(await summary(outcome, before)))
  } else if (ui.logs.length === 0) {
    console.log("nothing changed")
  }
  return code === 130 ? 130 : 0
}
