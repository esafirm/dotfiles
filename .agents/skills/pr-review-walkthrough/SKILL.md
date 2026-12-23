---
name: pr-review-walkthrough
description: >
  Formats PR and code reviews for fast human comprehension using a scannable
  top-down layout, numbered execution-order inline code comments (`// 1.`,
  `// 2.`, `// 3.`) for every bug, an existing-comments table, and an
  auto-rendered HTML diagram on non-trivial PRs when `html_render` is
  available. Presentation-only — stacks on top of `ponytail-review`,
  `code-review-and-quality`, or repo-specific review skills. Use whenever
  reviewing a PR, diff, commit, or branch, or when the user asks for a review
  walkthrough or visualization.
---

This skill owns **how** a code review is presented. Pair it with an analysis
skill (`ponytail-review`, `code-review-and-quality`, and any repo-specific
conventions) for **what** to check.

Goal: a busy human should grasp the verdict in 5 seconds, trace every bug in
one read without jumping back and forth, and see the exact fix immediately.

---

## 1. Numbered execution-order code walkthroughs (for every bug)

Never explain a non-trivial bug with prose alone. Show the **minimal actual
code** involved (trimmed to ~10–25 lines, including connected code from
another function or file when the bug crosses a boundary) and annotate the
lines directly in **runtime execution order** with `// 1.`, `// 2.`, `// 3.`:

- Number comments follow the **order lines actually execute**, even when
  control jumps across functions, callbacks, threads, or `finally` blocks.
- Keep each inline comment to one short phrase: what runs, what state flips,
  or where it pauses/queues/fails.
- If a short prose recap is still helpful (for example, explaining a thread or
  queueing interaction), reuse the exact same `1, 2, 3` numbers.
- Follow immediately with **Impact** (one sentence) and a minimal **Fix**
  snippet showing the corrected lines.

### Example shape

```kotlin
fun submit() {
    isLoading.value = true                      // 1. spinner turns on
    scope.launch {
        try {
            val result = runFlow()              // 2. finishes with Success
            if (result is Success) {
                reloadEvents.sendEvent()        // 3. triggers reload() inline on Main.immediate
            }
        } finally {
            isLoading.value = false             // 5. runs right after reload() suspends -> kills spinner!
        }
    }
}

suspend fun reload() {
    isLoading.value = true                      // 4. sets true, then suspends on delay/network
    delay(REFRESH_DELAY)
    fetchUpdatedState()
    isLoading.value = false
}
```

- **Impact:** The loading overlay vanishes and action buttons re-enable while
  `fetchUpdatedState()` is still in flight.
- **Fix:** Close `try / finally` around `runFlow()` only, and handle `result`
  afterward so `isLoading.value = false` runs before `reloadEvents.sendEvent()`.

---

## 2. Top-down reply layout

Present findings in this order; omit empty sections:

1. **TL;DR**
   - **What the PR does:** 1–2 sentences in plain English.
   - **Verdict:** `Approve` or `Request changes` + issue counts (e.g. `3 bugs, 2 gaps`).
2. **Must fix (Bugs)**
   - Numbered `1, 2, 3…` with clickable file/line references.
   - Each bug uses the numbered `// 1.`, `// 2.`, `// 3.` code walkthrough,
     1-sentence **Impact**, and minimal **Fix**.
3. **Should fix**
   - Tight bullets (missing tests for risky paths, dead code, architectural
     leaks). One to two lines each.
4. **Open PR comments** *(only when the PR already has open review threads)*
   - Compact Markdown table: `File | Comment | Take` (`Agree`, `No — keep as-is`,
     etc.) with a 1-line verified technical reason.
5. **Minor / Nice to have**
   - Short bullets for small cleanups (stale KDoc, leftover build plugins,
     minor simplifications).
6. **Not checked**
   - One line for anything material that could not be verified locally (e.g.
     on-device browser matrix, CI UI tests).

Keep prose crisp: no filler intros, no repeating the same bug three ways, no
style taste disguised as bugs.

---

## 3. Auto-rendered HTML visual (non-trivial PRs)

When the active host provides `html_preview` and `html_render` **and** the PR
is non-trivial (multiple bugs, architecture/control-flow shift, async/state
race, or several open review threads):

1. Build a self-contained HTML summary in a scratch/temp file containing:
   - **KPI strip** (4 cards): Verdict, Must Fix count, Should Fix count, Open
     Threads summary (or PR scope when no threads exist).
   - **Before vs After flow diagram** (clean SVG) whenever the PR changes
     architecture or control flow.
   - **Per-bug timeline / race / fault-chain SVGs** whose step numbers
     (`1.`, `2.`, `3.`) match the code walkthrough, each with a 1-line **Fix**
     bar underneath.
   - **Bottom 2-column summary**: Should Fix & Minor on the left; Open PR
     Comments (with verdict badges) on the right.
2. Follow the host's `html_render` styling contract:
   - Use host theme CSS variables (`--card`, `--foreground`, `--border`,
     `--destructive`, `--warning`, `--success`, `--info`, etc.), never
     hardcoded hex colors.
   - Leave `html`, `body`, and the outer wrapper without a background color,
     border, or outer card.
   - Keep total height compact (ideally ≤ 1,800 px at 728 px width) and wrap
     SVGs/tables cleanly for narrow viewports.
3. Call `html_preview`, inspect the rendered PNG to confirm zero overlap or
   clipping, then call `html_render` using the reported `contentHeight`.
4. **Coordinate the visual with the text reply:** do not restate the visual
   word-for-word. Let the visual carry the 5-second overview (KPIs, Before vs
   After, bug timelines, comment summary) and put the **numbered `// 1.`,
   `// 2.`, `// 3.` code walkthroughs and exact Fix snippets** in the reply
   below it (plus any detail not shown in the diagram).

Skip the HTML visual for small/clean PRs (e.g. single-file fix, no bugs, no
flow change) or when the host has no `html_render` tool — use the Markdown
layout alone.
