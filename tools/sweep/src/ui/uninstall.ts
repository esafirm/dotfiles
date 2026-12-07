// The uninstall tab: pick apps, then review what goes with them.
import type { Frame, Key, Rect, StyleInput } from "tui"
import { createStore } from "../model.ts"
import { ago, fmtKb, kb, pool } from "../sys.ts"
import { type App, caskApps, findApps, planUninstall, quitApps } from "../uninstall.ts"
import type { Context, Screen } from "./app.ts"
import {
  barText,
  type Checklist,
  checklistBusy,
  checklistCapturing,
  checklistDetail,
  checklistHelp,
  checklistKeys,
  createChecklist,
  drawChecklist,
} from "./checklist.ts"
import { fit, isChar, moveKey, pad, padStart, scrollTo, spans, spinner, style } from "./common.ts"

type Sort = "size" | "name" | "unused"

export function createUninstall(ctx: Context): Screen {
  let apps: App[] = []
  let loading = false
  let sizing = 0
  const marked = new Set<string>()
  let cursor = 0
  let top = 0
  let page = 10
  let filter = ""
  let filtering = false
  let sort: Sort = "size"
  let message = ""
  let review: Checklist | null = null
  let reviewing: App[] = []

  const visible = (): App[] => {
    const needle = filter.toLowerCase()
    const list = apps.filter((app) => needle === "" || app.name.toLowerCase().includes(needle) || app.bid.toLowerCase().includes(needle))
    if (sort === "size") list.sort((a, b) => b.kb - a.kb || a.name.localeCompare(b.name))
    // never used first, then the longest unused
    else if (sort === "unused") list.sort((a, b) => a.lastUsed - b.lastUsed || a.name.localeCompare(b.name))
    else list.sort((a, b) => a.name.localeCompare(b.name))
    return list
  }

  const load = async () => {
    loading = true
    ctx.redraw()
    const [found, casks] = await Promise.all([findApps(), caskApps()])
    for (const app of found) app.cask = casks.get(app.path.slice(app.path.lastIndexOf("/") + 1)) ?? ""
    apps = found
    loading = false
    sizing = apps.length
    ctx.redraw()
    await pool(apps, 4, async (app) => {
      app.kb = await kb(app.path)
      sizing--
      ctx.redraw()
    })
  }

  const startReview = (targets: App[]) => {
    reviewing = targets
    const store = createStore(ctx.redraw)
    review = createChecklist(store, {
      screen: "uninstall",
      verb: "trash",
      empty: "nothing found",
      runOnTerminal: (items) => ctx.runOnTerminal("uninstall", items),
      log: ctx.log,
      redraw: ctx.redraw,
      before: () => quitApps(reviewing),
      back: () => {
        // apps that are gone leave the list
        if (review) {
          const gone = new Set(review.store.items.filter((item) => item.state === "done" && item.action?.type === "trash").map((item) => item.detail))
          apps = apps.filter((app) => !gone.has(app.path))
          ctx.refreshFree()
        }
        review = null
        marked.clear()
      },
    })
    void planUninstall(store, targets)
  }

  const keys = (key: Key): boolean => {
    if (review) return checklistKeys(review, key)
    if (filtering) {
      if (key.name === "escape") {
        filter = ""
        filtering = false
      } else if (key.name === "enter") {
        filtering = false
      } else if (key.name === "backspace") {
        filter = filter.slice(0, -1)
      } else if (key.name === "char" && !key.ctrl) {
        filter += key.text
      } else {
        const next = moveKey(key, cursor, visible().length, page)
        if (next === null) return false
        cursor = next
        return true
      }
      cursor = 0
      return true
    }
    message = ""
    const list = visible()
    const next = moveKey(key, cursor, list.length, page)
    if (next !== null) {
      cursor = next
      return true
    }
    const app = list[cursor]
    if (key.name === "char" && key.text === " ") {
      if (app) {
        if (marked.has(app.path)) marked.delete(app.path)
        else marked.add(app.path)
        cursor = Math.min(list.length - 1, cursor + 1)
      }
      return true
    }
    if (key.name === "enter") {
      const targets = marked.size > 0 ? apps.filter((a) => marked.has(a.path)) : app ? [app] : []
      if (targets.length > 0) startReview(targets)
      return true
    }
    if (isChar(key, "/")) {
      filtering = true
      return true
    }
    if (isChar(key, "s")) {
      sort = sort === "size" ? "unused" : sort === "unused" ? "name" : "size"
      return true
    }
    if (isChar(key, "r") && !loading) {
      void load()
      return true
    }
    if (key.name === "escape" && filter !== "") {
      filter = ""
      return true
    }
    return false
  }

  const view = (frame: Frame, rect: Rect) => {
    if (review) {
      drawChecklist(frame, review, rect)
      return
    }
    const list = visible()
    const head: [string, StyleInput][] = [[`${apps.length} apps`, style.bold]]
    if (loading) head.push([`  ${spinner(frame)} finding apps`, style.accent])
    else if (sizing > 0) head.push([`  ${spinner(frame)} sizing ${sizing}`, style.accent])
    if (marked.size > 0) head.push([`  ${marked.size} marked`, style.yellow])
    head.push([`  by ${sort === "unused" ? "last used" : sort}`, style.dim])
    if (filter !== "" || filtering) head.push([`  filter: ${filter}${filtering ? "▏" : ""}`, style.yellow])
    spans(frame, rect, rect.y, head, false)

    const body: Rect = { x: rect.x, y: rect.y + 2, columns: rect.columns, rows: Math.max(1, rect.rows - 2) }
    page = Math.max(1, body.rows - 1)
    cursor = Math.max(0, Math.min(list.length - 1, cursor))
    top = scrollTo(cursor, top, body.rows)
    top = Math.max(0, Math.min(top, list.length - body.rows))
    const biggest = Math.max(1, ...apps.map((app) => app.kb))
    const nameWidth = Math.min(32, Math.max(12, ...list.map((app) => app.name.length)))
    for (let i = 0; i < body.rows; i++) {
      const app = list[top + i]
      if (!app) break
      const mark: [string, StyleInput] = marked.has(app.path) ? ["●", style.yellow] : [" ", {}]
      spans(frame, body, body.y + i, [
        [` ${mark[0]} `, mark[1]],
        [padStart(app.kb < 0 ? spinner(frame) : fmtKb(app.kb), 6), app.kb >= 1048576 ? style.yellow : {}],
        [" " + barText(app.kb < 0 ? 0 : app.kb / biggest, 6) + "  ", style.green],
        [pad(fit(app.name, nameWidth), nameWidth), style.bold],
        ["  " + pad(fit(app.version, 14), 14), style.dim],
        ["  " + pad(app.lastUsed ? "used " + ago(app.lastUsed) : "never used", 16), app.lastUsed && Date.now() - app.lastUsed < 90 * 86400000 ? style.dim : style.yellow],
        [app.cask ? `  brew ${app.cask}` : "", style.accent],
      ], top + i === cursor)
    }
    if (list.length > body.rows) {
      const label = ` ${top + 1}-${Math.min(list.length, top + body.rows)} of ${list.length} `
      spans(frame, { ...rect, x: rect.x + rect.columns - label.length, columns: label.length }, rect.y + 1, [[label, style.dim]], false)
    }
  }

  const screen: Screen = {
    start: () => void load(),
    view,
    keys,
    help: () => {
      if (review) return checklistHelp(review)
      if (filtering) return "type to filter · enter keep · esc clear"
      return "↑↓ move · space mark · enter review leftovers · / filter · s sort · r reload"
    },
    detail: () => {
      if (review) return checklistDetail(review)
      if (message !== "") return message
      const app = visible()[cursor]
      return app ? `${app.path}${app.bid ? "  " + app.bid : ""}` : ""
    },
    busy: () => (review ? checklistBusy(review) : false),
    capturing: () => (review ? checklistCapturing(review) : filtering),
  }
  return screen
}
