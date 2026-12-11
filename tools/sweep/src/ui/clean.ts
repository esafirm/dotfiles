// The clean tab: the scan streams rows in while you pick.
import { type CleanOptions, scanClean } from "../clean.ts"
import { createStore, selectedItems } from "../model.ts"
import type { Context, Screen } from "./app.ts"
import {
  type Checklist,
  checklistBusy,
  checklistCapturing,
  checklistDetail,
  checklistHelp,
  checklistKeys,
  createChecklist,
  drawChecklist,
} from "./checklist.ts"

export function createClean(ctx: Context, options: CleanOptions): Screen {
  let list: Checklist
  const scan = () => {
    const store = createStore(ctx.redraw)
    list = createChecklist(store, {
      screen: "clean",
      verb: "delete",
      empty: "nothing to clean",
      runOnTerminal: (items) => ctx.runOnTerminal("clean", items),
      log: ctx.log,
      redraw: () => {
        ctx.redraw()
        ctx.refreshFree()
      },
      rescan: scan,
      free: ctx.free,
    })
    void scanClean(store, options).then(() => ctx.redraw())
    ctx.redraw()
  }
  list = createChecklist(createStore(ctx.redraw), { screen: "clean", verb: "delete", empty: "", runOnTerminal: () => {}, log: ctx.log, redraw: ctx.redraw })
  const screen: Screen = {
    start: scan,
    view: (frame, body) => drawChecklist(frame, list, body),
    keys: (key) => checklistKeys(list, key),
    help: () => (list.store.scanning || checklistCapturing(list) ? checklistHelp(list) : checklistHelp(list) + " · r rescan"),
    detail: () => checklistDetail(list),
    busy: () => checklistBusy(list),
    capturing: () => checklistCapturing(list),
    pickedKb: () => selectedItems(list.store).reduce((sum, item) => sum + (item.kind === "del" ? item.kb : 0), 0),
  }
  return screen
}
