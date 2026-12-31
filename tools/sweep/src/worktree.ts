// Finding linked worktrees anywhere, and saving their work on a branch before they go.
import { base, exists, isDir, lines, ls, parent, readText, realOr, run, within } from "./sys.ts"

const SEARCH_DEPTH = 6

// big folders that hold caches or packages, never a checkout someone works in
const SKIP_HOME = ["Library", ".Trash", ".gradle", ".cache", ".npm", ".android"]

/** Resolves a path git wrote down, which may be relative to the folder it is in. */
const resolveIn = (dir: string, path: string) => realOr(path.startsWith("/") ? path : `${dir}/${path}`)

/** Checkouts that may be linked worktrees: found under the roots, or registered in a repo found there. */
export async function findWorktrees(home: string, roots: readonly string[]): Promise<string[]> {
  const outside = roots.map((root) => realOr(root)).filter((root) => root !== "" && !root.startsWith(realOr(home) + "/"))
  const skip = SKIP_HOME.flatMap((name) => ["-path", `${home}/${name}`, "-o"])
  const prune = ["(", ...skip, "-name", "node_modules", "-o", "-name", "build", ")", "-prune"]
  const { out } = await run("find", [home, ...outside, "-maxdepth", String(SEARCH_DEPTH), ...prune, "-o", "-name", ".git", "-print", "-prune"])
  const repos = new Set<string>()
  const found = new Set<string>()
  for (const git of lines(out)) {
    if (isDir(git)) {
      repos.add(realOr(git))
      continue
    }
    // a linked worktree's .git is a file naming REPO/worktrees/ID. Submodules name REPO/modules/ID.
    const gitdir = resolveIn(parent(git), readText(git).replace(/^gitdir: /, "").trim())
    if (base(parent(gitdir)) !== "worktrees") continue
    found.add(parent(git))
    repos.add(parent(parent(gitdir)))
  }
  // the repo knows its worktrees wherever they are, temp folders and other disks included
  for (const repo of repos) {
    for (const id of ls(`${repo}/worktrees`)) {
      const dir = `${repo}/worktrees/${id}`
      const git = resolveIn(dir, readText(`${dir}/gitdir`).trim())
      if (base(git) === ".git") found.add(parent(git))
    }
  }
  return [...found]
}

const IN_PROGRESS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "BISECT_LOG"]

const gitStatus = (wt: string) =>
  run("git", ["--no-optional-locks", "-C", wt, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"])

/** Why the changes can't go in a commit, "" when they can. */
export async function saveBlocker(wt: string): Promise<string> {
  const gitdir = await run("git", ["-C", wt, "rev-parse", "--absolute-git-dir"])
  const status = await gitStatus(wt)
  if (gitdir.code !== 0 || status.code !== 0) return "git failed"
  if (IN_PROGRESS.some((name) => exists(`${gitdir.out.trim()}/${name}`))) return "a merge or rebase is in progress"
  for (const line of lines(status.out)) {
    // a commit would hold only a pointer to a repo inside this one, not its files
    if (line.startsWith("?? ") && /\/"?$/.test(line)) return "another git repo is inside"
  }
  return ""
}

// output a build or a package manager brings back
const REBUILT = ["build", ".gradle", ".kotlin", ".cxx", "node_modules", "target", ".next", ".nuxt", ".output", ".svelte-kit", ".turbo", "__pycache__", ".DS_Store"]

/** What git ignores in a worktree and no build brings back, like local.properties: no branch keeps it. */
export async function ignoredFiles(wt: string): Promise<string[]> {
  const { code, out } = await run("git", ["--no-optional-locks", "-C", wt, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"])
  if (code !== 0) return ["files git could not list"]
  const found = out.split("\0").filter((path) => path !== "" && !REBUILT.includes(base(path.replace(/\/$/, ""))))
  // git names a whole folder when everything in it is ignored, even when that is only build output
  const dirs = found.filter((path) => path.endsWith("/")).map((path) => `${wt}/${path.slice(0, -1)}`)
  const skip = REBUILT.flatMap((name, i) => (i === 0 ? ["-name", name] : ["-o", "-name", name]))
  const holding = new Set<string>()
  for (let i = 0; i < dirs.length; i += 400) {
    const files = lines((await run("find", [...dirs.slice(i, i + 400), "(", ...skip, ")", "-prune", "-o", "!", "-type", "d", "-print"])).out)
    for (const dir of within(dirs, files)) holding.add(dir)
  }
  return found.filter((path) => !path.endsWith("/") || holding.has(`${wt}/${path.slice(0, -1)}`))
}

/** The branch a worktree is on, "" when detached. */
export async function branchOf(wt: string): Promise<string> {
  return (await run("git", ["-C", wt, "symbolic-ref", "--quiet", "--short", "HEAD"])).out.trim()
}

/**
 * Commits all changes to the worktree's branch, or to a new sweep/NAME branch when it is on none.
 * True only when nothing is left uncommitted.
 */
export async function saveToBranch(wt: string): Promise<boolean> {
  if ((await saveBlocker(wt)) !== "") return false
  // no hooks or signing: they can fail, prompt or change files
  const git = (...args: string[]) => run("git", ["-C", wt, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args])
  if ((await branchOf(wt)) === "") {
    const name = `sweep/${base(wt).replace(/[^A-Za-z0-9_-]+/g, "-")}`
    let branch = name
    for (let n = 2; (await git("show-ref", "--verify", "--quiet", `refs/heads/${branch}`)).code === 0; n++) branch = `${name}-${n}`
    if ((await git("switch", "--quiet", "--create", branch)).code !== 0) return false
  }
  if ((await gitStatus(wt)).out !== "") {
    if ((await git("add", "--all")).code !== 0) return false
    if ((await git("commit", "--quiet", "--message", `WIP - Save uncommitted changes from ${base(wt)}`)).code !== 0) return false
  }
  const left = await gitStatus(wt)
  return left.code === 0 && left.out === ""
}
