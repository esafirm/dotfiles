---
name: vein
description: Find and run the user's personal command-line tools through the `vein` router. Use before reaching for Jira or Confluence, Jenkins CI, Google Play releases and ANRs, Telegram messages, cloud sandboxes, disk cleanup, repo reports, dotfiles checks or any other personal or work CLI, and when the user says "vein" or "my tools". It lists what exists, fills in credentials, and marks which calls need the user's OK.
---

# vein: the user's own tools

```bash
vein search jenkins build      # tools that fit, or all of them with no words
vein get jenkins               # commands, examples, and which calls are safe
vein jenkins failures <build-url>
```

- `vein <tool> ...` runs the real tool: same output, stdin and exit code. Arguments after the tool name
  go to it untouched. Missing credentials are filled in, so don't read the secrets file.
- **A call not listed as safe exits 3 and does not run.** Show the user the command it prints and
  wait for a yes to that command. Only then run the `vein --yes <tool> ...` line. An earlier yes to
  something else doesn't count, and never add `--yes` on the first try.
- If a tool's notes name a skill, read that skill first.
- `vein doctor` finds missing programs, secrets and key files, and tells when vein itself is old.

## When a login is missing

- A tool with `secrets`: the value belongs in `~/dotfiles/secrets` as `NAME='value'`. Ask the user to
  add it, or use a private secret prompt if your app has one. Never ask for it in chat or print it.
- It may already be on another machine: `vein secrets list` shows the synced groups, and
  `vein secrets pull <group>` brings one up to date.
- `vein secrets push` uploads secrets, so ask first and name them. Never run `vein secrets key`: it
  prints the key, which is only for the user.
- A tool without `secrets` keeps its own login (`acli`, `instabox`). Ask the user to run its login command.

## Adding a tool

Add a `[[tool]]` to a file in `~/.config/vein/`, then run `vein doctor`:

- `tools.toml` is in the public dotfiles repo: general tools only.
- Any other `.toml` file there is local. Work tools, internal hosts and job names go in one of those.

List under `safe` only calls that read. Rules match the leading arguments word by word, so check that
nothing after them can change or delete something. Leave a call out when unsure.
