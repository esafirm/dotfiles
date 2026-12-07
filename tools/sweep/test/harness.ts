// Drives the real screens in a headless terminal.
import { createTestApp } from "tui"
import { defaultCleanOptions } from "../src/clean.ts"
import { createUi, type Tab } from "../src/ui/app.ts"

export function harness(tab: Tab, path = "", columns = 120, rows = 30) {
  const state = { stopped: false }
  const handle = { redraw: () => {} }
  const options = defaultCleanOptions()
  const ui = createUi(tab, options, path, { redraw: () => handle.redraw(), stop: () => (state.stopped = true) })
  const app = createTestApp({ columns, rows, view: ui.view, keys: ui.keys })
  handle.redraw = () => app.frame.redraw()
  ui.start()
  app.settle()
  return { app, ui, state, screen: () => (app.settle(), app.screen().join("\n")) }
}

/** Waits until `check` passes, up to `ms`. */
export async function until(check: () => boolean, ms = 60000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out")
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
