// The optimize tab: maintenance commands, run on the terminal so sudo can ask.
import { addItem, createStore, type Store } from "../model.ts"
import { exists } from "../sys.ts"
import type { Context, Screen } from "./app.ts"
import {
  checklistBusy,
  checklistCapturing,
  checklistDetail,
  checklistHelp,
  checklistKeys,
  createChecklist,
  drawChecklist,
} from "./checklist.ts"

const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

interface Task {
  section: string
  label: string
  why: string
  argv: string[]
  picked: boolean
}

function tasks(): Task[] {
  const list: Task[] = [
    {
      section: "no password",
      label: "Rebuild Launch Services",
      why: "fixes duplicate or stale apps in Open With and default apps",
      argv: [LSREGISTER, "-kill", "-r", "-domain", "local", "-domain", "system", "-domain", "user"],
      picked: true,
    },
    {
      section: "no password",
      label: "Reset Quick Look",
      why: "clears the thumbnail cache and reloads preview plugins",
      argv: ["sh", "-c", "qlmanage -r cache && qlmanage -r"],
      picked: true,
    },
    {
      section: "no password",
      label: "Clear your font caches",
      why: "fixes garbled or missing fonts; apps reload fonts on next launch",
      argv: ["atsutil", "databases", "-removeUser"],
      picked: false,
    },
    {
      section: "no password",
      label: "Restart Dock and Finder",
      why: "refreshes Launchpad, the Dock and Finder windows",
      argv: ["sh", "-c", "killall Dock; killall Finder"],
      picked: false,
    },
    {
      section: "needs password",
      label: "Flush DNS cache",
      why: "picks up DNS changes now instead of when entries expire",
      argv: ["sudo", "sh", "-c", "dscacheutil -flushcache && killall -HUP mDNSResponder"],
      picked: true,
    },
    {
      section: "needs password",
      label: "Free inactive memory",
      why: "purges disk caches from memory; macOS refills them as needed",
      argv: ["sudo", "purge"],
      picked: false,
    },
    {
      section: "needs password",
      label: "Clear system font caches",
      why: "the full font reset; restart afterwards",
      argv: ["sudo", "atsutil", "databases", "-remove"],
      picked: false,
    },
    {
      section: "needs password",
      label: "Rebuild the Spotlight index",
      why: "fixes missing search results; reindexing takes a while and uses CPU",
      argv: ["sudo", "mdutil", "-E", "/"],
      picked: false,
    },
  ]
  return list.filter((task) => task.argv[0] !== LSREGISTER || exists(LSREGISTER))
}

function fill(store: Store) {
  for (const task of tasks()) {
    const shown = task.argv[0] === LSREGISTER ? "lsregister -kill -r -domain local -domain system -domain user" : task.argv.join(" ").replace("sh -c ", "")
    addItem(store, task.section, {
      kind: "cmd",
      kb: 0,
      label: task.label,
      reason: shown,
      detail: task.why,
      action: { type: "cmd", argv: task.argv },
      selected: task.picked,
    })
  }
}

export function createOptimize(ctx: Context): Screen {
  const store = createStore(ctx.redraw)
  const list = createChecklist(store, {
    screen: "optimize",
    verb: "run",
    empty: "no tasks",
    runOnTerminal: (items) => ctx.runOnTerminal("optimize", items),
    log: ctx.log,
    redraw: ctx.redraw,
  })
  const screen: Screen = {
    start: () => fill(store),
    view: (frame, body) => drawChecklist(frame, list, body),
    keys: (key) => checklistKeys(list, key),
    help: () => checklistHelp(list),
    detail: () => checklistDetail(list),
    busy: () => checklistBusy(list),
    capturing: () => checklistCapturing(list),
  }
  return screen
}
