<p align="center">
  <img src="assets/logo.png" alt="Esa's Dotfiles logo" width="160">
</p>

## Esa's Dotfiles

> This is a readme directed mainly for me.

## Setup

The first thing you should remember is:

1. Generate yout SSH key
2. Update that key to remote repo (Github for dotfiles)
3. Clone dotfiles to `~/dotfiles` (the shell config expects this location)

For the managed shell config, install [Oh My Zsh](https://ohmyz.sh/) first and use Zsh
as your login shell. Setup links the theme but does not install Oh My Zsh or change
your login shell.

Run `./setup.sh`. It previews the changes and asks before applying them (default: no).

```sh
./setup.sh --dry-run          # Preview only. No file changes or installs.
./setup.sh --only links       # Config links, Claude MCP, Git hooks, and Ghostex include.
./setup.sh --only t3          # T3 Code provider instances, shared preferences, theme, and typography.
./setup.sh --only brew        # Just missing Homebrew packages and apps.
./setup.sh --yes              # Apply all steps without the setup prompt.
./setup.sh --help
```

Setup finds the repository from its own location, not `$DOT` or your working directory.
It skips correct links, missing optional sources, and installed packages.
Oh My Zsh is optional. Missing tools are reported and their steps skipped.
Homebrew is installed only when missing. Formulae and casks use separate install commands.
There is no bulk upgrade, cleanup, or recursive skill deletion. Homebrew
can still install or upgrade dependencies required by a new package. Installers may prompt
for sudo.
Homebrew metadata is not refreshed automatically. If an install fails because metadata
is stale, run `brew update` yourself before retrying. This does not upgrade packages.

When `jq` is available, unchanged Claude MCP entries are skipped. Otherwise entries
are refreshed on each run, with one full Claude config backup before changes. The
config is `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` when overridden.
Backups are retained without automatic pruning.

Conflicting files, directories, and symlinks are moved intact into a private
`~/.dotfiles-backups/<run>/` directory, preserving physical absolute paths beneath it.
Setup refuses symlinked or foreign-owned backup directories and enforces owner-only
directory access. Configs edited in place (Claude's MCP config, this repo's Git config,
and Ghostex's appearance include) are copied there first. The output shows every backup
path. To restore a conflict, move
the new link aside, then move its backup back to the original path. To undo an in-place
edit, copy the backed-up file over the original. Stop the affected app before restoring
its config, and keep any newer edits you want first. Backups may contain credentials.

Setup stops on errors and names the failed step. Completed steps are not automatically
rolled back. Fix the reported issue and rerun, or use `--only` for the affected step.
Piped/non-interactive runs require `--yes` or `--dry-run`. Prefer this entry point over
the lower-level setup scripts, which apply immediately without arguments and reject
options rather than silently ignoring them.

### Checking a machine

Each applied step is recorded in `~/.local/state/dotfiles/applied` with the commit,
the date, and a checksum of the step's inputs. Linked files show their current content
already, so only the inputs a step copies or registers count (setup scripts, the T3
config, the sweep sources). Run `dotfiles-status` to see the commit, how far it is from
upstream (it fetches first, `--no-fetch` skips that), and which steps need a rerun.
New interactive shells print one line when a step needs a rerun, from local state only.

`dotfiles-status --verify` checks the machine itself instead of the record: it dry-runs
the links, t3 and theme steps and lists whatever they would still change (a missing
`~/.local/bin` link, a T3 provider that is not registered). It exits 1 on drift, and
names the `setup.sh --only` command that fixes each step.

Safety checks (isolated homes and fake installers, no actual installs):
`python3 -B tests/test_setup.py`.

### Self-test (macOS and Linux, Steam Deck included)

`tests/selftest` checks that the repo works on the machine it runs on. It copies the
repo to a throwaway folder (git-ignored files such as `secrets` are never copied) and
runs the unit tests, the hook checks, a scan for macOS-only shell idioms
(`sed -i ''`, a bare `stat -f`, `date -v`), and a real `setup.sh --only links` into a
throwaway home, once with `jq` and once without. A second setup run must change
nothing, no link may dangle, and agy's settings must keep their own keys and mode.

`tests/selftest --steamdeck` runs the same in an x86_64 Arch Linux container as user
`deck`, since SteamOS is Arch based. It needs Docker (OrbStack works) and builds the
`dotfiles-selftest-steamdeck` image on first use. On Apple silicon it runs under
emulation and takes a few minutes. On the Deck itself, run `tests/selftest` directly.

## VScode 

> We do have an instruction in the README file in `/vscode` 

## Android 

> We do have an instruction in the README file in `/android` 

## Vim

For plugin we use [vim-plug](https://github.com/junegunn/vim-plug) and the setup is already included in `setup.sh`

## Agent instructions

`.agents/AGENTS.md` is the single shared instruction file. `setup-symlink.sh` links it to `~/.claude/CLAUDE.md`, `~/.gemini/GEMINI.md`, and `~/.config/opencode/AGENTS.md`. Claude Code only reads `AGENTS.md` at project level, so the user-level `~/.claude/CLAUDE.md` link is still required.

## T3 Code

`setup-t3.sh` writes T3 Code's provider instances into
`$T3CODE_HOME/userdata/settings.json` (default `~/.t3/userdata/settings.json`).
It merges shared preferences from `.config/t3/settings.json` and
`.config/t3/client-settings.json`, keeps other settings, and copies previous files to the backup directory
first. The step needs `jq` and is skipped when the settings file does not exist.

- `opencode` uses `~/.local/bin/opencode-profile`, so servers that T3 spawns
  honor the global Claude profile.
- `opencodeFree` ("Free Models") uses `~/.local/bin/opencode-free`. It starts
  [Our Free Model](https://github.com/Ebony-Vinyl/dsh-our-free-model) with
  `bin/ofm` (pinned tag, data in `~/.our-free-model`, loopback only) and adds
  its models as the `ofm` provider. It is a separate instance so work projects
  never pick it by accident. Personal projects only: it spoofs the OpenCode
  client and sends prompts to third-party relays. `ofm admin` prints the login
  link for the admin page, where account channels are added.
- `codex` ("Codex") uses the existing CLI, `~/.local/bin/codex` when present
  and `codex` from PATH otherwise, with `setupMode: existing`, so it keeps your `~/.codex` login and config instead of
  installing a managed copy.
- `antigravity` ("Antigravity") uses the agy CLI at `~/.local/bin/agy`, which
  serves ACP itself (`agy acp`). T3 only auto-detects its managed
  `agy_acp_server.par`, so the path is set explicitly. The instance is left
  unchanged when agy is not installed. T3 does not reuse the `agy` login. It
  runs agy with its own `GEMINI_HOME` per instance, so sign in once from
  Settings > Providers > Antigravity on each machine.
- `agy_work` ("AGY Work") is a second agy instance for the work Google account,
  set up the same way. T3 keys each instance's home by its id
  (`providers/antigravity/<sha256 of id>`), so the two logins stay separate,
  and changing the binary path keeps the login.
- `claudeAgent` ("Claude Work") uses `~/.claude-work` as its
  `CLAUDE_CONFIG_DIR`.
- `claudeAgentPersonal` ("Claude Personal") leaves `CLAUDE_CONFIG_DIR` unset,
  so it uses the default `~/.claude.json` and its Keychain entry. Setting
  `~/.claude` explicitly selects a different Keychain entry and appears signed
  out.
- T3 hides an instance until its account is signed in. Each profile needs one
  `claude auth login` (with `CLAUDE_CONFIG_DIR=~/.claude-work` for work).

Restart T3 Code if a provider instance does not show up after setup.

### Theme and typography

`.config/t3/themes/dotfiles.json` is a dark theme that matches the Ghostty
palette in `.config/ghostty/appearance`: the `#16181a` canvas, the `#7aa2f7`
accent, and the same terminal colors. Setup copies every file in
`.config/t3/themes/` to `~/.t3/userdata/themes/`, which publishes it. Then it
runs `t3 theme set dotfiles` once. It skips that when `t3 theme show` already
reports `dotfiles`, so a theme you pick later in Settings > Appearance stays
until the next `t3 theme set`. Without the `t3` CLI the theme is still
published, and you can select it in the app.

Typography lives in `.config/t3/client-settings.json`. Code and terminal use
Fira Code. Interface and composer stay on the system font (empty
`fontFamilySans` and `fontFamilyComposer`). Sizes are 17 for the interface, 14
for the prompt and code, and 12 for the terminal, the same as Ghostty.

### Sync between machines

Quit T3 Code, pull this repo, then run `./setup.sh --only t3 --yes` on each
machine. Launch T3 Code once before initial setup so its settings files exist.
Restart it afterwards. This is an explicit apply, not live or two-way sync.
Edit the shared files above to change defaults across machines. App UI changes
stay local until you copy the relevant preference into those files.

The files are merged rather than symlinked because T3 writes its own settings
and provider paths differ between machines. Logins, browser profiles, onboarding,
project overrides, desktop state, and caches are not shared. Hidden-model lists
remain local because installed providers and available models can differ.
Worktree cleanup (`storageCleanup`) also stays local, because it deletes
worktrees on its own. The shared default and fallback models apply only when
their provider instance exists on that machine. Without agy, the local fallback
stays.
Install Fira Code separately if you want the same code font.

Upstream documents [server model preferences](https://github.com/pingdotgg/t3code/blob/main/docs/user/composer.md)
and [shared theme files](https://github.com/pingdotgg/t3code/blob/main/docs/user/appearance.md).

## MCP Sync

`opencode.jsonc` is the source of truth for MCP servers, their permissions, and shell permissions. Every other agent follows it:

- Claude Code, both profiles (`~/.claude` and `~/.claude-work`, which T3 runs as "Claude Personal" and "Claude Work"), and Codex: servers are registered by the `shared_mcp` lines in `setup-symlink.sh`. Codex gets denied tools as `disabled_tools`.
- Claude permissions live in `.config/claude/settings.json`. Bash rules mirror the opencode `shell` rules. `.config/claude/work-settings.json` carries the same permissions and `MCP_TIMEOUT` for the work profile.
- agy (`.gemini/config/mcp_config.json`) lists the same servers, plus agy-only ones. agy's `mcp(...)` permissions are in `.gemini/antigravity-cli/settings.json`. agy rewrites that file on save, so setup writes only the `permissions` and `enableTelemetry` keys into the live copy instead of linking it. The Gemini CLI is not used, so `~/.gemini` holds only agy's files.

`.githooks/pre-push` runs `.githooks/verify-mcp-sync` to block pushes when any of these drift. `setup-symlink.sh` enables it with `git config core.hooksPath .githooks`.

## Secret checks

The pre-push hook scans committed content in every outgoing commit, including values later deleted or replaced. It checks MCP sync at each pushed tip, independently of uncommitted changes. New branches and unknown remote baselines scan their full reachable history, so old leaks can block them too.

- `python3 -I .githooks/verify-content --all` checks tracked working files.
- `python3 -I .githooks/verify-content --history` checks all locally reachable Git history.
- `python3 -m unittest discover -s tests` runs the regression tests.

Checks cover common token formats, credential fields, sensitive filenames (including binary key containers), and absolute home paths. Tracked symlinks are checked as links, not followed into private local files. Reports never print credential values. A deliberate text match can use `content-check: ignore` on that line. The shared Android debug keystore is intentionally public and is the only key-container filename exception.

Keep workspace trust records and credentials local. If a real secret was committed, revoke or rotate it first. Deleting the current value does not remove it from history. These checks are a safety net, not proof that every possible secret format is absent, and local hooks can be bypassed.

## Manual Setup

Currently, we still need to manually setup this because we haven't found a way to automate it.

- Initliazation of [Cleanshot](https://cleanshot.com/)
## Directory Structure

- `scripts/` — zsh function scripts ONLY (sourced at shell startup via `for file in $DOT/scripts/*; do source $file`). All files here must define shell functions or aliases only, and must never execute commands or call `exec` at top-level. Note: this loop runs *before* Homebrew is in `$PATH`.
- `bin/` — standalone executables and CLI wrappers placed on `$PATH`.
- `kotlin/kscripts/` — Kotlin `.kts` scripts (NOT zsh source-able). Invoked via aliases like `jk='kotlin $DOT/kotlin/kscripts/...'`.

> **Critical Rule:** Never put executable CLI scripts, top-level runner scripts, `.kts`, `.py`, or other non-function files in `scripts/`. They will be `source`d on every shell startup, fail if dependencies like `node` are not in the early `$PATH`, and terminate the login shell (e.g. crashing Ghostty on launch). Executable scripts always belong in `bin/`.

## vein, the tool router

`vein` lets agents find and run personal CLIs (`vein search`, `vein get jenkins`, `vein jenkins ...`). It fills in
the credentials a tool needs from `secrets`, and refuses any call that is not listed as safe unless
it gets `--yes` before the tool's name. That is a reminder to ask, not a lock.

- Program: its own private repo, `esafirm/vein`. `./setup.sh --only tools` installs or updates it,
  after `gh auth login`, and asks once for the key to the encrypted `personal` secrets.
- Secrets: `vein secrets push personal` and `vein secrets pull personal` sync them between machines.
- Tools: `.config/vein/tools.toml`, linked into `~/.config/vein/`. Other `.toml` files in that
  folder are read too and stay local, which is where work tools go.
- Agents learn about it from `.agents/skills/vein`.

## MCP & Secrets Conventions

1. **No Tokens in Tracked Files**: Sensitive API tokens and credentials must always go into `secrets` (which is `.gitignore`d). Never hardcode tokens in git-tracked MCP JSON files (`mcp_config.json`, `settings.json`, `mcp.json`, `opencode.jsonc`).
2. **No Absolute App Paths in Configs**: Avoid machine-specific paths like `/Applications/SomeApp.app/...` in tracked MCP configs.
3. **Use `bin/` Executable Wrappers**: Place a launcher script in `bin/` (e.g. `bin/firebase-mcp`) that:
   - Bootstraps `$PATH` (e.g., includes `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`).
   - Reads the required token dynamically from `secrets`.
   - Locates and `exec`s the target runtime.
   - MCP configs can then simply declare `"command": "firebase-mcp"`, keeping the repository safe, portable, and clean.


## Author

esafirm
