// Plain output for --dry-run, --apply and pipes: one block per section as it finishes.
import { applyQuiet, createOutcome, paint, printResult, summary } from "./apply.ts"
import { type CleanOptions, scanClean } from "./clean.ts"
import { createStore, forceable, forceItem, type Item, sectionKb, type Store } from "./model.ts"
import { diskKb, fmtKb, freeKb } from "./sys.ts"

const columns = () => process.stdout.columns || 120

function cut(label: string, width: number) {
  return label.length > width ? "..." + label.slice(label.length - width + 3) : label
}

export function renderSection(store: Store, section: string): string {
  const rows = store.items.filter((item) => item.section === section)
  if (rows.length === 0) return ""
  let width = 0
  for (const item of rows) {
    if (item.kind !== "note") width = Math.max(width, item.label.length)
  }
  width = Math.min(width, Math.max(24, columns() - 40))
  const total = sectionKb(store, section, false)
  const out: string[] = ["", paint.bold(section) + (total > 0 ? "  " + paint.green(fmtKb(total)) : "")]
  for (const item of rows) {
    const size = fmtKb(item.kb).padStart(6)
    const label = cut(item.label, width).padEnd(width)
    switch (item.kind) {
      case "note":
        out.push(`  ${"".padStart(6)}  ${paint.dim(item.label + (item.reason ? "  " + item.reason : ""))}`)
        break
      case "del":
        out.push(`  ${item.kb >= 1048576 ? paint.yellow(size) : size}  ${label}  ${paint.dim(item.reason)}`)
        break
      case "keep":
        out.push(paint.dim(`  ${size}  ${label}  kept${item.reason ? ", " + item.reason : ""}`))
        break
      case "cmd":
        out.push(`  ${paint.dim(size)}  ${label}  ${paint.cyan("$ " + item.reason)}`)
        break
    }
  }
  return out.join("\n")
}

export async function reportClean(options: CleanOptions, apply: boolean) {
  const progress = process.stderr.isTTY === true
  const printed = new Set<string>()
  let lastStatus = ""
  const store = createStore(() => {
    // a section is complete once the scan moved past it
    for (const section of store.sections) {
      if (printed.has(section)) continue
      if (section === store.status) break
      if (store.open.has(section)) continue
      printed.add(section)
      if (progress) process.stderr.write("\r\u001b[K")
      const text = renderSection(store, section)
      if (text !== "") console.log(text)
    }
    if (progress && store.status !== lastStatus) {
      lastStatus = store.status
      process.stderr.write(`\r\u001b[K${store.status ? paint.dim(`  scanning ${store.status}...`) : ""}`)
    }
  })
  const mode = apply ? paint.red("apply") : "dry run"
  const disk = await diskKb()
  const space = disk.free > 0 ? ` · ${fmtKb(disk.free)} free${disk.total > 0 ? ` of ${fmtKb(disk.total)}` : ""}` : ""
  console.log(`${paint.bold("sweep")}  ${paint.dim(`· ${mode} · older than ${options.days}d${space}`)}`)
  await scanClean(store, options)

  const wanted = (item: Item) => options.only.length === 0 || options.only.some((text) => item.label.includes(text) || item.detail.includes(text))
  if (options.kept) {
    const matching = store.items.filter((item) => forceable(item) && wanted(item))
    // a worktree takes its build output along, so that row would count twice
    const trees = matching.filter((item) => item.force?.action.type === "worktree")
    matching.filter((item) => trees.includes(item) || !trees.some((tree) => tree.detail === item.detail)).forEach((item) => forceItem(item))
  }
  const safe: Item[] = store.items.filter((item) => item.kind === "del" && wanted(item))
  const total = safe.reduce((sum, item) => sum + item.kb, 0)
  console.log("")
  if (safe.length === 0) {
    console.log(paint.bold(options.only.length > 0 ? "no removable row matches --only" : "nothing sweep can reclaim on its own"))
  } else {
    console.log(`${paint.bold(paint.green(fmtKb(total)))} reclaimable in ${safe.length} items${options.only.length > 0 ? " matching --only" : ""}`)
    if (options.only.length > 0) for (const item of safe) console.log(`  ${fmtKb(item.kb).padStart(6)}  ${item.detail}${item.force ? "  " + paint.dim(item.force.warning + (item.force.lost ? `, and git ignores these, so they are lost: ${item.force.lost}` : "")) : ""}`)
  }
  if (!options.builds && !options.all) {
    console.log(paint.dim("recent build output is kept, --builds includes it"))
  }
  if (!apply) {
    if (store.items.some((item) => item.kind === "del" || item.kind === "cmd")) {
      console.log(paint.dim("nothing deleted. run sweep in a terminal to pick, or --apply for all"))
    }
    return
  }
  // --apply never runs the commands listed under "run these yourself"
  if (safe.length === 0) return
  console.log("")
  const before = await freeKb()
  const outcome = createOutcome()
  let shown = 0
  await applyQuiet("clean", safe, outcome, () => {
    while (shown < outcome.done.length) printResult(outcome.done[shown++]!)
  })
  console.log("\n" + paint.bold(await summary(outcome, before)))
}
