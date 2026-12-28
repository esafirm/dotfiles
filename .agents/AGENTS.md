## File deletion discipline

Applies to **every agent in every tool** (Claude Code on either profile, Codex, opencode, Gemini) and to every subagent or fan-out agent they start. When you brief a subagent, pass this section on: a subagent does not inherit it by itself, and one has already typed `rm -rf` in a command.

`rm` is restricted by tool permissions — treat that as intentional and never
work around it (no blank-shell writes, no `git rm`, no shell tricks).
Deletion is always the **last task in every execution**: finish all edits,
moves, and renames first, then batch removals at the end.

Removals are staged soft-deletes: move files with
`ai-trash <repo-relative-path>...` into
`$TMPDIR/ai-trash/<repo>/`, which preserves repo-relative paths and is
restorable via `ai-trash --restore` and `--list`. Only once the staged
batch is verified correct, empty it permanently with
`ai-trash --empty` — the single sanctioned `rm`, scoped strictly inside
the trash dir. `ai-trash` is on PATH for every agent (`bin/ai-trash`, linked
into `~/.local/bin`). See the `file-ops` skill, and `/trash` in opencode.

When a plan pivots mid-session, regenerate the removal list from
`git status` at cleanup time — never carry a hand-maintained list across
architecture changes. Verify the list against the current diff before
staging, and compile/test the affected modules afterwards.

## Paid Actions Need Confirmation

Applies to every agent and every subagent. Pass this section on when you brief one.

- Anything that costs money needs my explicit confirmation before it runs. That includes paid API calls, `treg call`, metered cloud resources, purchases and top-ups. Ask first, with the tool, the price per call and the expected total. My picking an option, a plan or a "recommended" choice is not approval to spend.
- Generate images with a subscription agent first: Codex (`codex`, its built-in image generation) or Antigravity (`agy`). Use a paid image API (treg, Gemini Image, GPT Image, Seedream and the like) only when I explicitly tell you to generate with an API, and still confirm the cost first.
- When you brief a subagent, tell it to stop and ask before spending money. A subagent never spends money on its own.

## Git Worktrees

Never create a worktree on your own. Ask first, every time, and say why you think
one is needed. This includes the `worktree_create` tool.

Default to not using one. A worktree only pays for itself when there is a concrete
reason: work that must run in parallel, keeping a dirty checkout untouched, or a
long build running while edits continue elsewhere. For a normal edit and test loop,
stay in the current checkout. If the reason is weak, say so and skip it.

Confirm before removing, moving, or repointing an existing worktree as well.

## Gradle Build Cache

When a Gradle build fails and all tasks report `UP-TO-DATE`, **do not assume cache is the
problem** — the failure is almost certainly a real compilation error in your changes; check
the full build output. If you genuinely suspect a stale cache, **ask the user for confirmation**
before re-running with `--rerun-tasks` or any cache-busting flag.

## Dotfiles Script & MCP Conventions

- **`scripts/` vs `bin/`**: In `~/dotfiles`, `scripts/` is exclusively for shell function snippets sourced by `.zshrc` during shell startup (`for file in $DOT/scripts/*; do source $file`). NEVER place executable CLI tools, runners, or top-level scripts in `scripts/` — doing so executes them on every terminal open and crashes login shells (e.g. Ghostty). Executable scripts belong in `bin/` (and symlinked to `~/.local/bin/`).
- **Secrets & MCP Configs**: Never commit raw API tokens or local application paths into git-tracked MCP configuration files (`mcp_config.json`, `settings.json`, `opencode.jsonc`, etc.). Store tokens in `secrets` (git-ignored) and create a wrapper script in `bin/` that bootstraps PATH and loads the token dynamically.

## My Comment Style

- When writing PR comments or replies for me, use my voice: short, direct, conversational, and technically precise. Prefer a few plain sentences over a mini report, formal framing, or unnecessary headings.
- Use my actual PR comments as style samples when needed. Reuse samples already in context rather than fetching them every time. Match the tone, not typos or incidental emojis.
- Explain the concrete reason and consequence. Keep only the names and links needed to understand the point. Don't overstate behavior or certainty just to make the comment shorter.
- Use natural phrasing like "Keeping this for...", "We can't use... because...", or "Maybe it's better..." when it fits. Don't turn every comment into the same template.
- Avoid em dashes and semicolons in prose. Use plain punctuation. Drafting or approving wording does not authorize posting or editing a public comment.

## My Commit Message Style ("signature commit")

When I ask for a "signature commit" or "my signature commit", I mean this message format, not GPG
signing. When committing for me, use this format:

```
TICKET: Area - Subject

Simple description
```

- Example: `BLAN-31420: PageContainer - Retain VM in PageContainerState if Page inside NavPageDisplay`
- Drop the `TICKET: ` prefix when the work has no ticket: `Area - Subject`.
- Keep the description to a few plain sentences: what was wrong and what the change does.

## No AI Attribution

Never add AI attribution, credits, signatures, badges, or promotional footers to commits, PR titles or descriptions, comments, issues, documentation, or any other authored artifact. This includes "Generated by OpenAI", "Generated with Claude", and AI `Co-Authored-By` trailers such as DeepSeek, Claude, or OpenAI. Preserve legitimate human attribution, but do not add an AI co-author or generation message, regardless of which model or tool did the work.

## Prefer Shell Tools Over Python Scripts

Do not write or run ad-hoc Python scripts unless strictly necessary (e.g. complex data structures or logic that cannot be handled cleanly in shell). Prefer dedicated tools, standard CLI utilities, or bash pipelines (`grep`, `awk`, `sed`, `jq`) instead.

## Launching Chrome From Scripts

Applies to every agent and every subagent, one-off scripts included.

On macOS, Chrome copies its own app into the user temp folder at every start. The copy stays
behind when the script exits or is killed before Chrome closes.

- When a script launches the installed Google Chrome (Playwright `channel: 'chrome'`, Puppeteer,
  or the binary directly), pass `--disable-features=MacAppCodeSignClone`. If the script already
  passes `--disable-features`, add it to that list, since Chrome only reads the last one.
- Close the browser in a `finally` block, so a failed run doesn't leave Chrome open.
