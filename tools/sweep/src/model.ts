// The rows a scan produces and the actions that remove them.

/** del: sweep can remove it. keep: shown, never removed. cmd: a command for you. note: text. */
export type Kind = "del" | "keep" | "cmd" | "note"

export type Action =
  | { type: "rm"; path: string }
  | { type: "trash"; path: string }
  // files under dir untouched since the marker, only those matching name when given
  | { type: "old_files"; dir: string; marker: string; name?: string }
  // each path is checked again for activity before it goes
  | { type: "rm_list"; paths: string[]; marker: string }
  | { type: "installers"; dir: string; marker: string }
  // entries last used before marker, and after `after` when given
  | { type: "build_cache"; dir: string; marker: string; after?: string }
  | { type: "jdk_archives"; dir: string }
  // only for rows you forced. save: commit its changes to a branch first.
  // force: drop its changes, when they can't be saved
  | { type: "worktree"; main: string; path: string; force?: boolean; save?: boolean }
  | { type: "launch_agent"; path: string }
  // runs on the terminal after the screen closes, so sudo can ask
  | { type: "cmd"; argv: string[] }

export type State = "" | "running" | "done" | "failed"

/** How a kept row can still go, once you confirm what it costs. */
export interface Force {
  action: Action
  /** What is lost, shown in the confirm box. */
  warning: string
  /** Files that go with it and exist nowhere else, "" when there are none. */
  lost?: string
  /** The kept reason, restored when the row is unpicked. */
  reason: string
}

export interface Item {
  id: number
  section: string
  kind: Kind
  kb: number
  label: string
  /** Why it can go or stays; the command for cmd rows. */
  reason: string
  /** What the detail line shows: a full path or the command. */
  detail: string
  action: Action | null
  /** Set on kept rows you may remove anyway, after a confirm. */
  force: Force | null
  selected: boolean
  state: State
}

export interface Store {
  items: Item[]
  /** Sections in the order they were started. */
  sections: string[]
  /** What the scan is doing now, "" once it finished. */
  status: string
  scanning: boolean
  /** Sections that still get rows after the scan moved on. */
  open: Set<string>
  changed: () => void
}

export function createStore(changed: () => void): Store {
  const store: Store = { items: [], sections: [], status: "", scanning: false, open: new Set<string>(), changed }
  return store
}

let nextId = 1

export interface AddOptions {
  kind: Kind
  kb: number
  label: string
  reason: string
  detail: string
  action: Action | null
  force?: { action: Action; warning: string; lost?: string }
  selected?: boolean
}

export function addItem(store: Store, section: string, options: AddOptions): Item {
  if (!store.sections.includes(section)) {
    store.sections.push(section)
  }
  const item: Item = {
    id: nextId++,
    section,
    kind: options.kind,
    kb: options.kb,
    label: options.label,
    reason: options.reason,
    detail: options.detail,
    action: options.action,
    force: options.force ? { ...options.force, reason: options.reason } : null,
    selected: options.selected ?? options.kind === "del",
    state: "",
  }
  store.items.push(item)
  store.changed()
  return item
}

/** Items the user can pick: removable rows and commands. */
export function pickable(item: Item): boolean {
  return (item.kind === "del" || item.kind === "cmd") && item.state !== "done"
}

/** A kept row that can be forced and is not yet. */
export function forceable(item: Item): boolean {
  return item.kind === "keep" && item.force !== null && item.state !== "done"
}

/** Turns a kept row into a picked removal. */
export function forceItem(item: Item) {
  if (!item.force) return
  item.kind = "del"
  item.action = item.force.action
  item.reason = `forced, ${item.force.reason}`
  item.selected = true
}

/** Puts a forced row back to kept, so it never gets picked again by a group toggle. */
export function unforce(item: Item) {
  if (!item.force || item.kind !== "del") return
  item.kind = "keep"
  item.action = null
  item.reason = item.force.reason
  item.selected = false
}

/** Whether the action needs the terminal, so it runs after the screen closes. */
export function needsTty(item: Item): boolean {
  return item.action !== null && item.action.type === "cmd"
}

export function sectionKb(store: Store, section: string, selectedOnly: boolean): number {
  let total = 0
  for (const item of store.items) {
    if (item.section !== section || item.kind !== "del" || item.state === "done") continue
    if (selectedOnly && !item.selected) continue
    total += item.kb
  }
  return total
}

export function selectedItems(store: Store): Item[] {
  return store.items.filter((item) => item.selected && pickable(item) && item.state !== "running")
}
