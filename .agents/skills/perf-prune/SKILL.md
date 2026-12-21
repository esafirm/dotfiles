---
name: perf-prune
description: >
  Report-only performance and ANR audit of a project, returning a ranked,
  confidence-rated review list following Delete > Unblock > Defer > Reduce >
  Bound > Automate. Leads with the 5 highest-risk ANR and main-thread stall
  hotspots, backed by verified call paths, field data, or Perfetto traces.
  Changes nothing until the user picks items. Use for /perf-prune, "perf prune",
  "audit performance", "find ANR risks", "sweep for ANRs", "slow startup audit",
  "jank audit", or "memory leak sweep".
---

# Perf Prune

Read the project like the engineer on call for ANRs, slow starts, jank, and
OOMs. Find **real, reachable performance and ANR risks**, verify their thread
and lifecycle context, and hand back a ranked, confidence-rated list. The user
reviews the list and picks what to fix.

Every fix follows one ladder. Take the first step that works:

1. **Delete** unused expensive work: dead initializers, unused SDKs or
   analytics, unreached UI, redundant observers. Never optimize what should not
   run.
2. **Unblock** the main thread (ANR): sync I/O, DB, `SharedPreferences`
   first-read/`apply()` fsync, `runBlocking`, locks, binder storms,
   broadcast/service deadlines, WebView/KeyStore init, classloading spikes.
3. **Defer** critical-path startup and screen entry: move non-essential work
   out of `Application.onCreate`, `ContentProvider`, App Startup, DI eager
   graphs, or before first frame.
4. **Reduce** repeated or wasteful work: Compose recomposition storms,
   scroll/draw allocations, layout thrash, N+1 reads, uncached transforms,
   dispatcher misuse.
5. **Bound** memory, leaks, and GC pressure: retained `Activity`/`View`/
   `CoroutineScope` refs, unremoved listeners, unbounded caches, oversized
   bitmaps/assets, hot-loop allocation churn.
6. **Automate** only when nothing above solves it: Baseline Profiles,
   Macrobenchmark gates, `StrictMode` checks, CI startup/ANR guards.

No concrete call path or data, no item. Do not propose micro-optimizations
(collection swaps on tiny maps, speculative `inline`, style taste) without
evidence of frequency or cost.

## Arguments

Optional flags the user may pass:
- `[path or module]` — limit scope to a directory, package, or Gradle module.
- `--static` — skip runtime/device/field-data checks; code and config only.
- `--anr` — bias the sweep and cap toward ANR, main-thread blocking, and
  startup stalls.

## Rules

- **Report only.** Do not edit, delete, commit, or deploy anything during the
  sweep. Throwaway repro or grep scripts go in the scratchpad, never the repo.
  Read-only commands, lint, compile, and existing tests are fine.
- **Read callers and threads, not just hits.** A `runBlocking` in a worker or
  test is not an ANR. A helper called inside `onCreate`, `onResume`, a
  `BroadcastReceiver`, or a scroll callback *is*. Trace up to the entry point.
- **Check what already exists.** Don't duplicate field/trace protocols when
  dedicated skills are available (e.g. `perfetto-trace-analysis`,
  `android-startup`, or repo/personal ANR, startup-data, benchmark, and
  leak-check skills). Delegate to them when invoked with real data or devices.
- **Verify before you claim.** Re-read the exact code and its callers yourself
  for every Sure item. Anything whose thread, frequency, or reachability you
  could not confirm is Likely or Hunch, never Sure.
- **Respect device consent.** Never force-stop, clear data, install APKs,
  record traces, or download tools without explaining what will happen and
  getting explicit approval.

## 1. Baseline

- State the scope (path/module or whole repo) and what you did **not** inspect.
- Read the README, agent instructions (`AGENTS.md`, `CLAUDE.md`), build and
  release config (R8/ProGuard, shrinking, Baseline Profiles, Compose compiler
  metrics, Macrobenchmark modules), dependency list, manifests, and app entry
  points (`Application`, `ContentProvider`, App Startup initializers, launchers,
  background `Service`s, `BroadcastReceiver`s).
- Note the assumed **load and device tier**. On Android, ANRs and slow starts
  concentrate heavily on low-end devices (2–4 GB RAM, slow eMMC, thermal
  throttling) — do not assume a flagship developer phone.
- Check perf-relevant lint/static rules that are disabled (`StrictMode`,
  Compose stability checks, Android lint performance checks).
- **Fan out on big repos.** Split by module or hot area (startup/DI, core
  storage/network, top user-facing screens, background/services, media/rendering,
  build/release config) and assign read-only review subagents with this
  skill's ladder, rules, and [`anr-and-perf-patterns.md`](anr-and-perf-patterns.md).
  Merge, deduplicate, and re-verify every serious claim yourself.

## 2. Gather evidence (skip with `--static`)

Use the highest-signal evidence available — in this order — and record what
was missing:

1. **Field data** (if supplied or accessible via an existing ANR / startup
   field-data skill): top ANR themes (prefer full exports over capped top-N
   lists), foreground/user-perceived share, slow-start rate by RAM tier, top
   affected devices/versions. Let field themes steer where you sweep deepest.
2. **Existing traces / heap dumps** (if supplied): analyze with
   `perfetto-trace-analysis` (or equivalent). Always check wall time vs CPU
   time and thread states (`Running`, `Runnable`, `Sleeping`, `D`-state) — a
   long slice is not proof of CPU work.
3. **Device / benchmark checks** (only with consent and a real, representative
   build): prefer profilable/release builds and existing Macrobenchmark or
   startup/leak skills. Never use emulator or debug timings as proof of real
   speed; label them non-representative.

If no field data, trace, or device is available, run a static-only sweep and
say so clearly in **How I checked** — downgrade frequency-dependent claims
accordingly.

## 3. Sweep the code

Use [`anr-and-perf-patterns.md`](anr-and-perf-patterns.md) as the checklist,
grep heuristics, and false-positive filter for:

- **ANR & main-thread blocking** (including `SharedPreferences` `apply()`
  `QueuedWork` fsync stalls, locks/deadlocks, binder/IPC storms,
  `BroadcastReceiver` / foreground-`Service` deadlines, WebView/KeyStore)
- **Cold start & eager initialization** (`Application`, `ContentProvider`, App
  Startup, DI graphs, splash/first-frame blockers)
- **Jank, Compose & rendering** (recomposition, phase-deferred state reads,
  lazy lists, layout thrash, main-thread decoding, draw allocations)
- **Memory, leaks & GC pressure** (retained refs, listeners, unbounded caches,
  flow collection, bitmaps/assets, hot-loop churn)
- **Concurrency, I/O & background** (dispatcher misuse, swallowed
  `CancellationException`, uncancelled jobs, polling/wakelocks, N+1 calls)
- **Release & build config** (Baseline Profiles, R8/shrinking, debug libs or
  strict logging in release, Compose compiler metrics/reports)

For non-Android repos, skip Android-specific rows and apply the same ladder to
the platform's event/UI thread, startup path, hot loops, I/O, and memory.

Before calling any path unused or dead, search the whole tree (tests, config,
manifests, DI bindings, reflection/string refs, navigation/deeplinks, other
modules). When unsure about inheritance/delegation, check the graph or callers
directly.

## 4. Rate how sure you are

Every item gets **one confidence rating** and **one primary impact tag**
(`ANR`, `Startup`, `Jank`, `Memory`, `IO/IPC`, `Size`):

- **●●● Sure:** proven by trace/field data, or verified exact call chain from a
  real entry point onto the main thread / startup path / hot loop / leak root
  (include the chain).
- **●●○ Likely:** real bottleneck pattern verified in code, but frequency,
  contention, device severity, or runtime threading needs measurement to confirm
  how hard it hits.
- **●○○ Hunch:** plausible risk depending on payload size, OEM/OS behavior, or
  usage you cannot see. State the exact trace, query, or test that settles it.

Mark **(needs your call)** on anything that changes startup semantics,
caching/freshness, error handling, public API, saved data format, or
user-visible behavior (e.g. deferring auth/analytics/remote-config or dropping
eager prefetch), even when the item is Sure.

## 5. Report

Plain, short sentences. Lead with the risk, not the search process.

1. **One paragraph:** what the repo is, assumed load and device tier, which
   evidence you had (field/trace/device/static-only) and what was missing, and
   overall perf/ANR health plus any baseline check results.
2. **The rating key** (the three lines above, one line each).
3. **The 5 biggest ANR & stall hotspots.** Each: bold one-line claim, rating +
   impact tag, trigger path (`entry → thread → blocker`), `file:line`, two or
   three sentences on why it stalls and the smallest fix, plus field/trace ref
   if any. (If `--anr` is not set and fewer than 5 ANR hotspots exist, fill
   remaining slots with the highest-impact Startup/Jank/Memory stalls.)
4. **Everything else**, grouped **Delete, Unblock, Defer, Reduce, Bound,
   Automate** in that order, skipping empty groups. Number items inside each
   group so the user can say "Unblock 2, Defer 1". Each item: rating, impact
   tag, bold name, `file:line`, one or two sentences covering call path, fix,
   and rough size/risk, and what happens if skipped. Highest rated first inside
   each group.
5. **Verdict:** the 2–3 moves to do first and why, which metric each should move
   (ANR rate, TTID/TTFD, jank/p99 frame, retained heap), and what to measure
   first if field data is missing.
6. **How I checked:** evidence sources used, modules/paths skipped or
   unreachable, build/lint checks run, anything changed outside the repo,
   whether any process or device session is still running.
7. End with: "I haven't changed any files. Tell me which items to act on." and
   one line offering a cross-check of the Sure items by other models.

At most 30 items. If you dropped smaller ones, state how many, with two or
three examples.

## Cross-check (only when asked)

When the user asks for a cross-check, hand each reviewer the Sure claims with
their file locations and claimed call chains. Ask them to try to **disprove**
each one by checking the code, callers, threading, caching, and lock scope.
They may run read-only analysis or small repro scripts but must not edit
anything. Show a table with one row per claim and one column each for your
verdict and theirs. Downgrade or drop any claim they disprove.

## 6. When the user says go

- Do exactly the picked items. "Fix everything worth fixing" means Sure and
  Likely items. Skip Hunches and anything marked `(needs your call)` unless
  explicitly cleared; list what you skipped and why.
- **Measure before and after** whenever a runtime metric is claimed, using the
  same device, build type (prefer profilable/release), scenario, and warm-up
  discipline. Delegate to dedicated startup/benchmark/leak skills when present.
  If a fix only shifts work past first frame, call out the trade-off.
- Keep fixes small and independently testable (one cause at a time where
  practical). Edits first, deletions last — stage removals with `ai-trash` per
  the `file-ops` skill.
- Re-run lint, compile, and relevant tests. Verify behavior wasn't traded away
  for speed.
- Do not commit unless asked. When asked, use the user's commit format and
  split commits so each builds on its own.
