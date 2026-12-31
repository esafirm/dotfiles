// Runs the actions of picked items.
import type { Item } from "./model.ts"
import { exists, fmtKb, freeKb, logAction, run, runTty } from "./sys.ts"
import { saveToBranch } from "./worktree.ts"

/** True when nothing under `path` changed since the marker file. */
export async function idle(path: string, marker: string): Promise<boolean> {
  const { out } = await run("find", [path, "-newer", marker, "-print", "-quit"])
  return out === ""
}

const INSTALLERS = ["(", "-iname", "*.dmg", "-o", "-iname", "*.pkg", "-o", "-iname", "*.iso", "-o", "-iname", "*.zip", ")"]

/** find arguments for the old installers in a Downloads folder. */
export function installerArgs(dir: string, marker: string): string[] {
  return [dir, "-maxdepth", "1", "-type", "f", ...INSTALLERS, "!", "-newer", marker]
}

/** Moves a path to the Trash. Finder is the fallback: it asks for a password when one is needed. */
export async function trash(path: string): Promise<boolean> {
  await run("/usr/bin/trash", [path])
  if (!exists(path)) return true
  const script = `on run argv\ntell application "Finder" to delete (POSIX file (item 1 of argv) as alias)\nend run`
  await run("osascript", ["-e", script, path])
  return !exists(path)
}

let uid = ""

async function guiDomain(): Promise<string> {
  if (uid === "") {
    uid = (await run("id", ["-u"])).out.trim()
  }
  return `gui/${uid}`
}

/** Runs an item's action, unless it needs the terminal. True when it fully worked. */
export async function applyItem(item: Item): Promise<boolean> {
  const action = item.action
  if (action === null) return false
  switch (action.type) {
    case "rm":
      await run("rm", ["-rf", action.path])
      return !exists(action.path)
    case "trash":
      return trash(action.path)
    case "old_files": {
      const name = action.name === undefined ? [] : ["-name", action.name]
      const { code } = await run("find", [action.dir, "-type", "f", ...name, "!", "-newer", action.marker, "-exec", "rm", "-f", "{}", "+"])
      return code === 0
    }
    case "rm_list": {
      // a tool may have picked a path up since the scan: those stay
      let ok = true
      for (const path of action.paths) {
        if (!exists(path) || !(await idle(path, action.marker))) continue
        await run("rm", ["-rf", path])
        if (exists(path)) ok = false
      }
      return ok
    }
    case "installers": {
      const { code } = await run("find", [...installerArgs(action.dir, action.marker), "-exec", "rm", "-f", "{}", "+"])
      return code === 0
    }
    case "build_cache": {
      if (!exists(action.marker)) return false
      if (action.after !== undefined && !exists(action.after)) return false
      const after = action.after === undefined ? [] : ["-newer", action.after]
      const { code } = await run("find", [action.dir, "-type", "f", ...after, "!", "-newer", action.marker, "-delete"])
      return code === 0
    }
    case "jdk_archives": {
      const args = [action.dir, "-maxdepth", "1", "-type", "f", "(", "-name", "*.tar.gz", "-o", "-name", "*.zip", ")", "-delete"]
      const { code } = await run("find", args)
      return code === 0
    }
    case "worktree": {
      if (action.save && !(await saveToBranch(action.path))) return false
      // without --force git refuses when anything changed since the scan or the save
      const force = action.force ? ["--force"] : []
      const { code } = await run("git", ["-C", action.main, "worktree", "remove", ...force, "--", action.path])
      return code === 0
    }
    case "launch_agent":
      await run("launchctl", ["bootout", await guiDomain(), action.path])
      return trash(action.path)
    case "cmd":
      return false
  }
}

export interface Outcome {
  freed: number
  failed: number
  done: Item[]
}

export function createOutcome(): Outcome {
  const outcome: Outcome = { freed: 0, failed: 0, done: [] }
  return outcome
}

function record(outcome: Outcome, screen: string, item: Item, ok: boolean) {
  item.state = ok ? "done" : "failed"
  item.selected = false
  if (ok) {
    outcome.freed += item.kb
  } else {
    outcome.failed++
  }
  outcome.done.push(item)
  logAction(screen, ok, item.kb, item.label, item.detail)
}

/** Runs the items that need no terminal, one at a time, calling `changed` as each one starts and ends. */
export async function applyQuiet(screen: string, items: readonly Item[], outcome: Outcome, changed: () => void) {
  for (const item of items) {
    if (item.action === null || item.action.type === "cmd") continue
    item.state = "running"
    changed()
    record(outcome, screen, item, await applyItem(item))
    changed()
  }
}

const isTty = process.stdout.isTTY === true && !process.env["NO_COLOR"]
export const paint = {
  bold: (s: string) => (isTty ? `\u001b[1m${s}\u001b[0m` : s),
  dim: (s: string) => (isTty ? `\u001b[2m${s}\u001b[0m` : s),
  green: (s: string) => (isTty ? `\u001b[32m${s}\u001b[0m` : s),
  yellow: (s: string) => (isTty ? `\u001b[33m${s}\u001b[0m` : s),
  red: (s: string) => (isTty ? `\u001b[31m${s}\u001b[0m` : s),
  cyan: (s: string) => (isTty ? `\u001b[36m${s}\u001b[0m` : s),
}

export function printResult(item: Item) {
  const size = fmtKb(item.kb).padStart(6)
  if (item.state === "done") {
    console.log(`  ${paint.green("✓")} ${size}  ${item.label}`)
  } else {
    console.log(`  ${paint.red("✗")} ${size}  ${item.label} ${paint.dim("(failed or partly done)")}`)
  }
}

/** Runs the commands on the terminal, printing each one first. */
export function applyLoud(screen: string, items: readonly Item[], outcome: Outcome) {
  for (const item of items) {
    if (item.action === null || item.action.type !== "cmd") continue
    console.log(`  ${paint.cyan("$ " + item.reason)}`)
    record(outcome, screen, item, runTty(item.action.argv) === 0)
    printResult(item)
  }
}

/** The closing line: what was freed, and what df says the disk got, since du over-counts clones. */
export async function summary(outcome: Outcome, freeBefore: number): Promise<string> {
  const freeAfter = await freeKb()
  let line = `freed ${fmtKb(outcome.freed) || "0"}`
  if (outcome.failed > 0) line += `, ${outcome.failed} failed`
  if (freeBefore > 0 && freeAfter > 0) {
    const delta = (freeAfter - freeBefore) / 1048576
    line += `  free space ${delta >= 0 ? "+" : ""}${delta.toFixed(1)}G`
  }
  return line
}
