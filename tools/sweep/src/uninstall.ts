// Finds apps and the files they leave behind.
import { accessSync, constants } from "node:fs"
import { addItem, type Store } from "./model.ts"
import { base, children, HOME, isDir, kb, ls, parent, pool, run, tilde } from "./sys.ts"

export interface App {
  path: string
  name: string
  bid: string
  version: string
  /** -1 until du answers. */
  kb: number
  /** ms, 0 when Spotlight doesn't know. */
  lastUsed: number
  /** The Homebrew cask that installed it, or "". */
  cask: string
}

/** Third-party apps in /Applications and ~/Applications, one folder deep too. */
export async function findApps(): Promise<App[]> {
  const paths: string[] = []
  for (const root of ["/Applications", `${HOME}/Applications`]) {
    for (const entry of children(root, (name) => !name.startsWith("."))) {
      if (entry.endsWith(".app")) paths.push(entry)
      else if (isDir(entry)) paths.push(...children(entry, (name) => name.endsWith(".app")))
    }
  }
  const apps: App[] = []
  await pool(paths, 8, async (path) => {
    const app: App = { path, name: base(path).replace(/\.app$/, ""), bid: "", version: "", kb: -1, lastUsed: 0, cask: "" }
    const { out } = await run("mdls", ["-raw", "-name", "kMDItemCFBundleIdentifier", "-name", "kMDItemVersion", "-name", "kMDItemLastUsedDate", path])
    // mdls prints the attributes sorted by name, not in the order asked
    const [bid, used, version] = out.split("\u0000")
    if (bid && bid !== "(null)") app.bid = bid
    if (version && version !== "(null)") app.version = version
    if (used && used !== "(null)") app.lastUsed = Date.parse(used.replace(" ", "T").replace(" +0000", "Z")) || 0
    if (app.bid === "") {
      const plist = await run("plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", `${path}/Contents/Info.plist`])
      if (plist.code === 0) app.bid = plist.out.trim()
    }
    // Apple's own apps come with the system
    if (!app.bid.startsWith("com.apple.")) apps.push(app)
  })
  return apps.sort((a, b) => a.name.localeCompare(b.name))
}

/** App bundle names (Foo.app) to the cask that installed them. */
export async function caskApps(): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  const { code, out } = await run("brew", ["info", "--cask", "--json=v2", "--installed"])
  if (code !== 0) return map
  let data: unknown = null
  try {
    data = JSON.parse(out)
  } catch {
    return map
  }
  const casks = field(data, "casks")
  if (!Array.isArray(casks)) return map
  for (const cask of casks as unknown[]) {
    const token = field(cask, "token")
    const artifacts = field(cask, "artifacts")
    if (typeof token !== "string" || !Array.isArray(artifacts)) continue
    for (const artifact of artifacts as unknown[]) {
      const list = field(artifact, "app")
      if (!Array.isArray(list)) continue
      // an entry is "Foo.app", or { target: "Bar.app" } when brew renames it
      for (const entry of list as unknown[]) {
        const name = typeof entry === "string" ? entry : field(entry, "target")
        if (typeof name === "string") map.set(base(name), token)
      }
    }
  }
  return map
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return (value as Record<string, unknown>)[key]
}

interface Leftover {
  path: string
  /** Owned by root: removed with sudo on the terminal. */
  system: boolean
  agent: boolean
}

function writable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK)
    accessSync(parent(path), constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** Where an app keeps its support files, caches, preferences and agents. */
export function findLeftovers(app: App): Leftover[] {
  const found = new Map<string, Leftover>()
  const add = (path: string, system: boolean, agent = false) => {
    if (path === app.path || found.has(path)) return
    const leftover: Leftover = { path, system, agent }
    found.set(path, leftover)
  }
  const bid = app.bid
  const named = (name: string) => app.name.length >= 3 && name === app.name
  const byId = (name: string) => bid !== "" && (name === bid || name.startsWith(bid + "."))
  const scan = (dir: string, match: (name: string) => boolean, system: boolean, agent = false) => {
    for (const name of ls(dir)) {
      if (match(name)) add(`${dir}/${name}`, system, agent)
    }
  }
  const L = `${HOME}/Library`
  // IDEs keep versioned folders under a vendor: Caches/Google/AndroidStudio2025.1
  const compact = app.name.replace(/\s+/g, "").toLowerCase()
  if (compact.length >= 5) {
    for (const dir of ["Application Support", "Caches", "Logs"]) {
      for (const vendor of ["Google", "JetBrains"]) {
        scan(`${L}/${dir}/${vendor}`, (name) => name.toLowerCase().startsWith(compact), false)
      }
    }
  }
  for (const dir of ["Application Support", "Caches", "Logs", "WebKit", "HTTPStorages", "Application Scripts", "Containers", "Saved Application State", "Cookies", "Preferences", "Preferences/ByHost"]) {
    scan(`${L}/${dir}`, (name) => byId(name) || named(name), false)
  }
  if (bid !== "") {
    scan(`${L}/Group Containers`, (name) => name.endsWith("." + bid) || name === `group.${bid}`, false)
    scan(`${L}/LaunchAgents`, (name) => name.startsWith(bid) && name.endsWith(".plist"), false, true)
    for (const dir of ["Application Support", "Caches", "Preferences", "LaunchAgents", "LaunchDaemons", "PrivilegedHelperTools"]) {
      scan(`/Library/${dir}`, (name) => byId(name) || (dir === "Application Support" && named(name)), true)
    }
  }
  return [...found.values()]
}

/** Fills a checklist store: the app, then its leftovers, one section per app. */
export async function planUninstall(store: Store, apps: App[]) {
  store.scanning = true
  for (const app of apps) {
    store.status = app.name
    store.changed()
    const section = `${app.name}${app.version ? " " + app.version : ""}`
    const appKb = app.kb >= 0 ? app.kb : await kb(app.path)
    if (app.cask !== "") {
      addItem(store, section, {
        kind: "cmd",
        kb: appKb,
        label: base(app.path),
        reason: `brew uninstall --cask ${app.cask}`,
        detail: `installed by the ${app.cask} cask, so brew removes it and forgets it`,
        action: { type: "cmd", argv: ["brew", "uninstall", "--cask", app.cask] },
        selected: true,
      })
    } else if (writable(app.path)) {
      addItem(store, section, { kind: "del", kb: appKb, label: base(app.path), reason: "the app", detail: app.path, action: { type: "trash", path: app.path } })
    } else {
      addItem(store, section, {
        kind: "cmd",
        kb: appKb,
        label: base(app.path),
        reason: `sudo rm -rf "${app.path}"`,
        detail: "owned by root, so it needs your password",
        action: { type: "cmd", argv: ["sudo", "rm", "-rf", app.path] },
        selected: true,
      })
    }
    const leftovers = findLeftovers(app)
    const sizes: number[] = leftovers.map(() => 0)
    const indexes = leftovers.map((_, i) => i)
    await pool(indexes, 6, async (i) => {
      sizes[i] = await kb(leftovers[i]!.path)
    })
    leftovers.forEach((leftover, i) => {
      const label = tilde(leftover.path)
      if (leftover.system || !writable(leftover.path)) {
        const daemon = /\/Launch(Agents|Daemons)\//.test(leftover.path)
        const script = daemon ? 'launchctl bootout system "$1" 2>/dev/null; rm -rf "$1"' : 'rm -rf "$1"'
        addItem(store, section, {
          kind: "cmd",
          kb: sizes[i]!,
          label,
          reason: `sudo rm -rf "${leftover.path}"`,
          detail: daemon ? "a system launch item: unloaded, then removed" : "owned by root",
          action: { type: "cmd", argv: ["sudo", "sh", "-c", script, "sh", leftover.path] },
          selected: true,
        })
      } else {
        addItem(store, section, {
          kind: "del",
          kb: sizes[i]!,
          label,
          reason: leftover.agent ? "launch agent, unloaded first" : kindOf(leftover.path),
          detail: leftover.path,
          action: leftover.agent ? { type: "launch_agent", path: leftover.path } : { type: "trash", path: leftover.path },
        })
      }
    })
    if (leftovers.length === 0) {
      addItem(store, section, { kind: "note", kb: 0, label: "no leftovers found", reason: "", detail: "", action: null })
    }
  }
  store.status = ""
  store.scanning = false
  store.changed()
}

function kindOf(path: string): string {
  const match = /\/Library\/([^/]+)/.exec(path)
  const dir = match ? match[1]! : ""
  if (dir === "Preferences") return "preferences"
  if (dir === "Caches") return "cache"
  if (dir === "Containers" || dir === "Group Containers") return "app data (sandbox)"
  if (dir === "Application Support") return "app data"
  if (dir === "Saved Application State") return "window state"
  if (dir === "Logs") return "logs"
  return dir.toLowerCase()
}

/** Quits the apps that are running, and waits up to 5s for each. */
export async function quitApps(apps: App[]) {
  for (const app of apps) {
    const running = async () => (await run("pgrep", ["-f", `${app.path}/Contents/MacOS/`])).code === 0
    if (!(await running())) continue
    if (app.bid !== "") await run("osascript", ["-e", `quit app id "${app.bid.replace(/"/g, "")}"`])
    for (let i = 0; i < 25 && (await running()); i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 200))
    }
  }
}
