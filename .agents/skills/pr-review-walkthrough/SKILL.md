---
name: pr-review-walkthrough
description: >
  Formats PR and code reviews so a human can follow them quickly: TL;DR first,
  then a simple interactive visual that steps through syntax-coloured code with
  numbered inline comments, then the fix, then everything else.
  Presentation only. It stacks on top of `ponytail-review`,
  `code-review-and-quality`, or repo-specific review skills.
  Use whenever reviewing a PR, diff, commit, or branch, or when the user asks
  for a review walkthrough or visualization.
---

This skill owns **how** a review is presented. Pair it with an analysis skill
(`ponytail-review`, `code-review-and-quality`, and any repo-specific
conventions) for **what** to check.

Goal: the reader gets the verdict in 5 seconds and can follow each bug once,
top to bottom, without jumping around.

## 1. Order

Always this order. Omit empty sections.

1. **TL;DR**: what the PR does, the verdict with counts, and the main issue
   with how likely it is. One sentence each.
2. **Visualization**: what changed, then the commented code of each bug.
3. **Fix** for each bug, with the smallest code that fixes it. The page has it
   as a tab, and the reply has a copy that is easy to paste.
4. **Should fix**: numbered on from the bugs, one or two lines each.
5. **Open PR comments**: table of `File | Comment | Take`.
6. **Minor**: short bullets.
7. **Not checked**: anything material that was not verified.

`html_render` shows the page **above** the reply, so with a visual, parts 1 and
2 live in the page and the reply starts at part 3. Do not repeat the TL;DR or
the steps in the reply. Without a visual, all parts go in the reply.

## 2. Before calling something a bug

- Say what has to happen for it to trigger, and whether that is common or rare.
  Do not present a one-frame race as if every user hits it.
- Say whether the old code had it too.
- Read the replies on every thread, including resolved ones. If the author
  already accepted the risk, say so and say why it is still worth raising, or
  drop it.
- Prefer the fix that removes the cause over one that adds handling around it.
  Say when the fix was not compiled.

## 3. Code with numbered comments

Show each bug in the **real code**, with 3 to 5 numbered comments in the order
the code runs, not the order it sits in the files. When execution jumps to
another file or function, show that snippet next. Never replace the code with
prose steps alone.

- One comment is one plain sentence about the line below it.
- Trim each snippet to the enclosing function or block and the lines that
  matter. Keep the names and calls as they are in the PR.
- Give real line numbers, taken from the PR head commit and never from the local
  checkout. Copy lines as they are so the numbers stay true.
- Only the last step, where it breaks, is marked as the failure. It ends with
  what the user or caller sees.
- Two ways to trigger the same bug: walk the likelier one, mention the other in
  a sentence.
- Put each comment on **its own line above** the code. Never put it at the end
  of a code line: long lines wrap and the numbers end up scattered.

In the visual, write it as plain text inside `<pre class="walk">` and escape
`<` and `&`. The template adds syntax colours, number badges, and a highlight
on each comment and the line below it:

```text
== CheckoutViewModel.kt:600
// 1. The inner screen closes and puts its result in the queue.
results.send(result)

== CheckoutScreen.kt:123
// 2! The screen goes away, so the result is lost.
ResultListener(results)
```

`==` labels the file and gives the line number of the next line of code.
`// 1.` is a step, `// 2!` is the failing step in red, and `// 2+` is the step
that fixes it, in green. Comments are not counted as lines. When you
leave lines out, write `@@ 610` to jump to line 610. A comment must stay on one
source line. The page wraps it.

In Markdown, use the same layout in a fenced block with its language set, `.`
instead of `!`, lines within 72 characters, and `// CheckoutViewModel.kt:600` above
each snippet.

## 4. Visual

Make one when the host has `html_preview` and `html_render` and the PR has a
bug or changes control flow. Skip it for small clean PRs.

Copy `assets/review-visual.html` to a scratch file and fill it in. Keep its
styles and script, so every review looks the same:

- Simple layout: plain text and thin rules. No KPI cards, uppercase labels, or
  boxes inside boxes.
- Keep the colours, and give each one a meaning. Red breaks, amber is should
  fix, blue is changed or minor, green is the fix or an approval. Code always
  has syntax colours.
- Theme variables only, no fixed colours, and no page background.
- Before and after use everyday words ("Screen closes"), not class names. Mark
  what the PR changes with `changed` and where the bug is with `breaks`. Keep
  the legend under the flow, and drop entries whose colour is not used. Delete
  the section when the flow is the same.
- Give each bug two blocks, `data-tab="Bug"` and `data-tab="Fix"`. The script
  adds the switch between them and the buttons that step through the comments.
- Link the flow to the steps with `data-steps="1:2 1:3"` on a box, meaning steps
  2 and 3 of bug 1. It lights up when the reader reaches them.
- Interaction is only for following along. The page must read well with nothing
  clicked, so never put a finding only behind a click.
- Should fix, minor items, and PR comments stay in the reply.

Check it with `html_preview` in dark, light, and at width 390, then call
`html_render` with the reported `contentHeight`.

## 5. Wording

Short sentences and everyday words. Say what happens to the user before naming
the mechanism. No filler intros, no saying the same bug twice, no style taste
presented as a bug.
