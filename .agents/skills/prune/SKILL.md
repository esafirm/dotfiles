---
name: prune
description: >
  Audit a whole project for what is broken, inconsistent, inefficient or no
  longer needed, and return a review list ranked delete > simplify > optimize
  > automate, each item rated for how sure it is. Runs the app and screenshots
  every page when there is a UI, and leads with the 5 biggest hierarchy and
  density problems. Report only, changes nothing until the user picks items.
  Use for /prune, "prune this repo", "sweep this repo", "what's broken or no
  longer needed", "clean up this project", "audit and tell me how sure you are".
argument-hint: "[path or package] [--no-ui]"
---

# Prune

Read the project like its new owner and find everything that is **broken,
inconsistent, inefficient, or no longer needed**. The user reviews the list and
picks what to fix, so the report has to be checked, ranked and honest about
how sure each item is.

The fix for every item follows one ladder. Take the first step that works:

1. **Delete** it: dead code, unused files, props, options, flags, config, deps,
   tabs, banners, duplicate UI.
2. **Simplify** it: merge near-copies, one source of truth, drop a layer.
3. **Optimize** it: only for a slowness you can point at or measure.
4. **Automate** it: only when nothing above works.

So a slow feature nobody uses is a delete, not an optimization. Never propose
new tooling when removal solves it.

## Rules

- **Report only.** Do not edit, delete, commit or deploy anything during the
  sweep. Throwaway repro scripts go in the scratchpad, never the repo. Running
  lint, typecheck, tests, build and read-only commands is fine.
- **Read the whole project**, not just the diff or the obvious entry points:
  code, tests, scripts, CI, deploy config, docs and assets.
- **Verify before you claim.** Re-read the code and its callers yourself for
  every Sure item. Anything you couldn't confirm is Likely or Hunch, never Sure.

## 1. Baseline

- Scope is the path the user names, otherwise the whole repo. Say what you did
  not read.
- Read the README, the agent instructions (CLAUDE.md, AGENTS.md), build and
  deploy config, the dependency list and the entry points.
- Work out what the project does, who calls it, and the load it really sees.
  That load decides what counts as "inefficient".
- Run the project's own checks first: lint, typecheck, tests, build. Record
  what passes. A failing check is a finding.
- Look at lint config that turns rules off. Turn them back on in a scratch run
  and count what they would catch. Few hits means the rules can come back.
- **Fan out on big repos.** If the project is too large to read in one pass,
  split it by area and give each area to a read-only review subagent with this
  skill's ladder and rules. Merge their findings, drop duplicates, and re-check
  the serious ones yourself.

## 2. Run the app (skip with `--no-ui` or when there is no UI)

- Start it the way the project says (dev server, emulator, CLI). On Android,
  use the `android` CLI, `adb` and `blnav` where available. Background
  processes can hit a time limit, so say whether it is still running at the end.
- Open every page and screen state: wide, tablet and phone widths, light and
  dark, the empty state, an error state, every dialog, the 404 or fallback.
  Screenshot each one into the scratchpad and **look at every screenshot**.
  Name any screens you couldn't reach, and say why.
- Browser order: the user's Chrome extension, then the built-in browser or
  preview pane, then headless Chrome (Playwright with `channel: 'chrome'`).
  Move on as soon as one fails to produce frames, and say which you used.
- **Use a fresh browser profile.** Never clear storage, cookies or drafts in a
  browser the user also uses. If you did by mistake, say so in the report.
- Hierarchy and density problems to look for: the most important signal
  clipped, hidden or below the fold; rows of chrome before any content; the
  same number or control shown in several places; walls of equal-weight rows;
  loud elements that carry no information; labels repeated under a tab that
  already names them; panels that squeeze the main content; empty frames.

## 3. Read the code

- **Broken:** wrong output, crashes, edge cases (empty, zero, last item),
  callers that disagree with what a function returns, errors swallowed.
- **Inconsistent:** the same rule done two ways, keys or names in three styles,
  docs that no longer match the code, the same helper hand-written in N files.
- **Inefficient:** work repeated per render or per item, blocking requests,
  large assets shipped or committed. Measure before you call it slow.
- **No longer needed:** unused exports, files, props, deps, env fallbacks for
  hosts no longer used, generated output that is committed or not ignored,
  features the UI already says do not work.

Before calling anything unused, grep the whole tree for it, including tests,
config, docs, string and dynamic references, and other packages in the repo.

## 4. Rate how sure you are

Every item gets one rating:

- **●●● Sure:** seen while running the app, or in the exact code and grep'd.
- **●●○ Likely:** the fact is checked, but the fix is a judgment call.
- **●○○ Hunch:** depends on intent you cannot see. Say what would settle it.

Mark **(needs your call)** on anything that changes a public API, a saved data
format, user-visible behavior someone may rely on, or the product itself, even
when the item is Sure. These are decisions, not cleanups.

No concrete case, no item. No style taste, no "consider".

## 5. Report

Plain short sentences. Lead with the result, not the process.

1. **One paragraph:** what the repo does, the load you assumed, overall health
   and what the checks said.
2. **The rating key** (the three lines above, one line each).
3. **The 5 biggest hierarchy and density problems** (skip when there is no
   UI). Each: a bold one-line claim, the rating, two or three sentences on
   what you saw and why it hurts, and the screenshot by absolute path.
4. **Everything else**, grouped **Delete, Simplify, Broken or inconsistent,
   Optimize, Automate** in that order, skipping empty groups. Number items
   inside each group so the user can say "Delete 2, Simplify 1". Each item:
   rating, bold name, `file:line`, one or two sentences on the problem and the
   fix with a rough size ("delete, about 135 lines"), and what happens if we
   skip it. Highest rated first inside a group.
5. **Verdict:** what to do first and why, in two or three sentences, and the
   lean: about how many lines, dependencies and assets could go.
6. **How I checked:** which browser, how many screenshots and where, what you
   could not run or verify (live services, unreachable servers, a real
   device), anything you changed outside the repo (cleared storage, killed a
   process), whether the app is still running.
7. End with: "I haven't changed any files. Tell me which items to act on." and
   one line offering a cross-check of the Sure items by other models.

At most 30 items. If you dropped smaller ones, say how many, with two or three
examples.

## Cross-check (only when asked)

When the user asks for a cross-check, often naming the models, hand each
reviewer the Sure claims with their file locations. Ask them to try to prove
each one wrong by reading the code and its callers. They may run small repro
scripts but must not edit anything. Use the host's delegation tool for other
providers. When all reviewers are done, show a table with one row per claim
and one column each for your verdict and theirs. Downgrade or drop claims they
disprove.

## 6. When the user says go

- Do exactly the picked items. "Fix everything worth fixing" means Sure and
  Likely items. Skip Hunches and anything marked (needs your call) unless the
  user cleared it, and list what you skipped and why.
- Before fixing a noise or speed claim, measure it, then report the before and
  after numbers.
- Edits first, deletions last, staged with `ai-trash` per the `file-ops` skill.
- Re-run lint, typecheck, tests and build, then re-screenshot the screens you
  changed and look at them before you say a UI item is fixed.
- Update the docs and agent instructions that describe what you changed.
- Leave other people's uncommitted changes alone.
- Do not commit unless asked. When asked, use the user's signature commit
  format and split commits so each one builds on its own.
