#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/setup-common.sh"
[[ $# -eq 0 ]] || { printf 'Use ./setup.sh --only links for options such as --dry-run.\n' >&2; exit 2; }

# Each call is: setup_link "source in this repo" "destination".

## Shell and Git
setup_link "$SETUP_ROOT/.vimrc" "$HOME/.vimrc"
setup_link "$SETUP_ROOT/.zshenv" "$HOME/.zshenv"
setup_link "$SETUP_ROOT/.zshrc" "$HOME/.zshrc"
setup_link "$SETUP_ROOT/.warprc" "$HOME/.warprc"
setup_link "$SETUP_ROOT/.gitconfig" "$HOME/.gitconfig"
setup_link "$SETUP_ROOT/.tmux.conf" "$HOME/.tmux.conf"

## Neovim
setup_link "$SETUP_ROOT/.config/nvim" "$HOME/.config/nvim"

## Codex
# Codex reads ~/.codex/AGENTS.md. Its MCP servers and `rm` ban are written below (Shared MCP servers, Codex rm ban).
setup_link "$SETUP_ROOT/.agents/AGENTS.md" "$HOME/.codex/AGENTS.md"

## Gemini
setup_link "$SETUP_ROOT/.agents/AGENTS.md" "$HOME/.gemini/GEMINI.md"
# agy saves its settings by replacing the file, which turns a link into a plain file.
# So the repo copy only seeds a new machine. Later runs write just the keys this repo
# owns (permissions, enableTelemetry) and leave agy's own (model, trusted workspaces,
# toolPermission) alone.
# T3's agy runs `agy acp` from its own home per provider instance and reads
# <home>/antigravity-acp/settings.json, which also holds its login. Those files get the
# same keys, but only once T3 has created them, and are never linked.
agy_settings="$HOME/.gemini/antigravity-cli/settings.json"
agy_repo="$SETUP_ROOT/.gemini/antigravity-cli/settings.json"
agy_owned='.permissions == $repo[0].permissions and .enableTelemetry == $repo[0].enableTelemetry'
agy_merge() {  # agy_merge <live settings.json>: write the repo-owned keys, keep the rest
  local live="$1"
  if ! jq -n . >/dev/null 2>&1; then
    printf '  Skip agy permissions: jq is not installed\n'
  elif jq -e --slurpfile repo "$agy_repo" "$agy_owned" "$live" >/dev/null 2>&1; then
    printf '  Already in place: agy permissions in %s\n' "$live"
  else
    setup_backup "$live" copy
    printf '  Write agy permissions into %s\n' "$live"
    if [[ "$SETUP_DRY_RUN" != 1 ]]; then
      jq --slurpfile repo "$agy_repo" '.permissions = $repo[0].permissions | .enableTelemetry = $repo[0].enableTelemetry' \
        "$live" > "$live.$$.tmp"
      chmod "$(stat -c %a "$live" 2>/dev/null || stat -f %Lp "$live" 2>/dev/null || echo 600)" "$live.$$.tmp"
      mv -- "$live.$$.tmp" "$live"
    fi
  fi
}
if [[ ! -f "$agy_repo" ]]; then
  printf '  Skip missing source: %s\n' "$agy_repo"
else
  if [[ ! -e "$agy_settings" && ! -L "$agy_settings" ]] || [[ "$agy_settings" -ef "$agy_repo" ]]; then
    setup_link "$agy_repo" "$agy_settings"
  else
    agy_merge "$agy_settings"
  fi
  for agy_t3_settings in "$HOME"/.t3/userdata/providers/antigravity/*/antigravity-acp/settings.json; do
    if [[ -f "$agy_t3_settings" && ! -L "$agy_t3_settings" ]]; then agy_merge "$agy_t3_settings"; fi
  done
fi
setup_link "$SETUP_ROOT/.gemini/config/mcp_config.json" "$HOME/.gemini/config/mcp_config.json"

## Claude Code
setup_link "$SETUP_ROOT/.config/claude/settings.json" "$HOME/.claude/settings.json"
if [[ ! -e "$HOME/.claude/keybindings.json" && ! -L "$HOME/.claude/keybindings.json" ]]; then
  setup_link "$SETUP_ROOT/.config/claude/keybindings.json" "$HOME/.claude/keybindings.json"
else
  printf '  Keeping existing ~/.claude/keybindings.json (not replacing it)\n'
fi
setup_link "$SETUP_ROOT/.agents/AGENTS.md" "$HOME/.claude/CLAUDE.md"
if [[ -d "$HOME/.claude-work" ]]; then
  # Work profile (CLAUDE_CONFIG_DIR, used by T3's "Claude Work" and bin/opencode-claude): the same instructions,
  # plus a settings file with the personal permissions and MCP_TIMEOUT only (the personal settings.json carries
  # model and hooks). .githooks/verify-mcp-sync keeps those two parts equal.
  # Its skills link is set up with the other agents' below.
  setup_link "$SETUP_ROOT/.agents/AGENTS.md" "$HOME/.claude-work/CLAUDE.md"
  setup_link "$SETUP_ROOT/.config/claude/work-settings.json" "$HOME/.claude-work/settings.json"
fi
setup_link "$SETUP_ROOT/.config/claude/statusline-command.sh" "$HOME/.claude/statusline-command.sh"

## OpenCode
setup_link "$SETUP_ROOT/opencode.jsonc" "$HOME/.config/opencode/opencode.jsonc"
setup_link "$SETUP_ROOT/.agents/AGENTS.md" "$HOME/.config/opencode/AGENTS.md"
setup_link "$SETUP_ROOT/.config/opencode/cli.json" "$HOME/.config/opencode/cli.json"
setup_link "$SETUP_ROOT/.config/opencode/tui.jsonc" "$HOME/.config/opencode/tui.jsonc"
setup_link "$SETUP_ROOT/.config/opencode/plugins/auto-mode" "$HOME/.config/opencode/plugins/auto-mode"
setup_link "$SETUP_ROOT/.config/opencode/plugins/claude-profile" "$HOME/.config/opencode/plugins/claude-profile"
setup_link "$SETUP_ROOT/.config/opencode/package.json" "$HOME/.config/opencode/package.json"
setup_link "$SETUP_ROOT/.config/opencode/package-lock.json" "$HOME/.config/opencode/package-lock.json"
setup_link "$SETUP_ROOT/.config/opencode/.gitignore" "$HOME/.config/opencode/.gitignore"
setup_link "$SETUP_ROOT/.config/opencode/agents/advice.md" "$HOME/.config/opencode/agents/advice.md"
setup_link "$SETUP_ROOT/.config/opencode/agents/pr-reviewer.md" "$HOME/.config/opencode/agents/pr-reviewer.md"
setup_link "$SETUP_ROOT/.config/opencode/agents/verify-finding.md" "$HOME/.config/opencode/agents/verify-finding.md"
setup_link "$SETUP_ROOT/.config/opencode/commands/workflow-audit.md" "$HOME/.config/opencode/commands/workflow-audit.md"
setup_link "$SETUP_ROOT/.config/opencode/commands/advice.md" "$HOME/.config/opencode/commands/advice.md"
setup_link "$SETUP_ROOT/.config/opencode/commands/review-pr.md" "$HOME/.config/opencode/commands/review-pr.md"
setup_link "$SETUP_ROOT/.config/opencode/commands/verify.md" "$HOME/.config/opencode/commands/verify.md"
setup_link "$SETUP_ROOT/.config/opencode/commands/trash.md" "$HOME/.config/opencode/commands/trash.md"
setup_link "$SETUP_ROOT/.config/opencode/scripts/workflow-audit.sh" "$HOME/.config/opencode/scripts/workflow-audit.sh"
setup_link "$SETUP_ROOT/.config/opencode/scripts/review-pr.sh" "$HOME/.config/opencode/scripts/review-pr.sh"

## Shared agent skills
# .agents/skills is the only skill folder. Each agent gets the whole folder, and
# .githooks/verify-skills blocks a push that drops one of these links.
# Codex and opencode read ~/.agents/skills directly.
setup_link "$SETUP_ROOT/.agents/skills" "$HOME/.agents/skills"
setup_link "$SETUP_ROOT/.agents/.skill-lock.json" "$HOME/.agents/.skill-lock.json"
# Claude Code, personal and work profiles.
setup_link "$SETUP_ROOT/.agents/skills" "$HOME/.claude/skills"
if [[ -d "$HOME/.claude-work" ]]; then
  setup_link "$SETUP_ROOT/.agents/skills" "$HOME/.claude-work/skills"
fi
# Antigravity (agy).
setup_link "$SETUP_ROOT/.agents/skills" "$HOME/.gemini/config/skills"

## CLI tools
setup_link "$SETUP_ROOT/bin/ai-trash" "$HOME/.local/bin/ai-trash"
setup_link "$SETUP_ROOT/bin/opencode-claude" "$HOME/.local/bin/opencode-claude"
setup_link "$SETUP_ROOT/bin/opencode-profile" "$HOME/.local/bin/opencode-profile"
setup_link "$SETUP_ROOT/bin/opencode-free" "$HOME/.local/bin/opencode-free"
setup_link "$SETUP_ROOT/bin/ofm" "$HOME/.local/bin/ofm"
setup_link "$SETUP_ROOT/bin/firebase-mcp" "$HOME/.local/bin/firebase-mcp"
setup_link "$SETUP_ROOT/bin/play-store-mcp" "$HOME/.local/bin/play-store-mcp"
setup_link "$SETUP_ROOT/kotlin/kscripts/jenkins" "$SETUP_ROOT/bin/jenkins"

## vein, the tool router. Local-only tools sit next to this link.
setup_link "$SETUP_ROOT/.config/vein/tools.toml" "$HOME/.config/vein/tools.toml"

## Ghostty
setup_link "$SETUP_ROOT/.config/ghostty/config" "$HOME/.config/ghostty/config"
setup_link "$SETUP_ROOT/.config/ghostty/appearance" "$HOME/.config/ghostty/appearance"

# Ghostty loads both ~/.config/ghostty and ~/Library/Application Support, so
# linking the config into both places loads `config-file = appearance` twice
# and Ghostty reports "cycle detected". Back up the old duplicate links when
# they still point at this repo and keep the XDG location as the only one.
ghostty_macos="$HOME/Library/Application Support/com.mitchellh.ghostty"
for legacy in config appearance; do
  if [[ -L "$ghostty_macos/$legacy" &&
    "$ghostty_macos/$legacy" -ef "$SETUP_ROOT/.config/ghostty/$legacy" ]]; then
    setup_backup "$ghostty_macos/$legacy"
  fi
done

## Links into this repo whose source is gone (renamed or removed here)
# Move them to the setup backup instead of leaving them dangling.
while IFS= read -r -d '' link; do
  [[ "$(readlink -- "$link")" == "$SETUP_ROOT"/* && ! -e "$link" ]] || continue
  setup_backup "$link"
done < <(find "$HOME/.local/bin" "$HOME/.agents" "$HOME/.claude" "$HOME/.claude-work" "$HOME/.codex" \
  "$HOME/.gemini" "$HOME/.config" -maxdepth 3 -type l -print0 2>/dev/null)

## Shared MCP servers
# opencode.jsonc is the source of truth. .githooks/verify-mcp-sync checks each
# shared_mcp line against it: `shared_mcp NAME CLAUDE_JSON [CODEX_EXTRAS_JSON]`.
# Codex has no MCP deny rules, so denied tools become disabled_tools there.
# Claude's .claude.json and Codex's config.toml mix servers with runtime state,
# so servers go in through each CLI instead of a linked file. Claude gets them
# in both profiles: T3 runs "Claude Work" with CLAUDE_CONFIG_DIR=~/.claude-work
# and "Claude Personal" without it, so one profile alone leaves the other bare.
# jq is optional for Claude (without it, entries are refreshed) and required for Codex.
mcp_backed_up="|"
mcp_backup_once() {
  case "$mcp_backed_up" in *"|$1|"*) return 0 ;; esac
  # Mark it even when absent, so a file this run creates is never backed up mid-run.
  mcp_backed_up="$mcp_backed_up$1|"
  [[ ! -f "$1" ]] || setup_backup "$1" copy
}

claude_profiles=(personal)
[[ ! -d "$HOME/.claude-work" ]] || claude_profiles+=(work)
# Personal must run without CLAUDE_CONFIG_DIR, even when setup runs inside a work session.
claude_in() {
  local profile="$1"
  shift
  if [[ "$profile" == personal ]]; then
    env -u CLAUDE_CONFIG_DIR claude "$@"
  else
    env CLAUDE_CONFIG_DIR="$HOME/.claude-work" claude "$@"
  fi
}

claude_mcp() {
  local name="$1" spec="$2" profile config
  local comparison='def defaults: .args //= [] | .env //= {}; (.mcpServers[$name] | defaults) == ($expected | defaults)'
  for profile in "${claude_profiles[@]}"; do
    config="$HOME/.claude.json"
    [[ "$profile" == personal ]] || config="$HOME/.claude-work/.claude.json"
    if [[ -f "$config" ]] &&
      jq -e --arg name "$name" --argjson expected "$spec" "$comparison" "$config" >/dev/null 2>&1; then
      printf '  MCP already configured (Claude %s): %s\n' "$profile" "$name"
      continue
    fi
    mcp_backup_once "$config"
    # remove returns nonzero for absent entries. The following add must succeed.
    setup_run claude_in "$profile" mcp remove -s user "$name" >/dev/null 2>&1 || true
    setup_run claude_in "$profile" mcp add-json -s user "$name" "$spec"
  done
}

codex_home="${CODEX_HOME:-$HOME/.codex}"
codex_mcp() {
  local name="$1" spec="$2" extras="${3:-"{}"}" config="$codex_home/config.toml" shape expected actual block
  shape='if .url then del(.command, .args) else del(.url) end'
  expected="$(jq -nc --argjson s "$spec" --argjson x "$extras" "{url: \$s.url, command: \$s.command,
    args: (\$s.args // []), disabled_tools: (\$x.disabled_tools // []),
    startup_timeout_sec: \$x.startup_timeout_sec} | $shape")"
  actual="$(codex mcp get "$name" --json 2>/dev/null | jq -c "{url: .transport.url, command: .transport.command,
    args: (.transport.args // []), disabled_tools: (.disabled_tools // []),
    startup_timeout_sec: (.startup_timeout_sec | if . == null then null else floor end)} | $shape" 2>/dev/null || true)"
  if [[ "$expected" == "$actual" ]]; then
    printf '  MCP already configured (Codex): %s\n' "$name"
    return 0
  fi
  # `codex mcp add` can't set disabled_tools or timeouts, so write the table ourselves.
  block="$(jq -nr --arg name "$name" --argjson s "$spec" --argjson x "$extras" '
    def arr: "[" + (map(tojson) | join(", ")) + "]";
    "[mcp_servers.\($name)]",
    (if $s.url then "url = \($s.url | tojson)"
     else "command = \($s.command | tojson)", (if ($s.args // []) != [] then "args = \($s.args | arr)" else empty end) end),
    (if $x.startup_timeout_sec then "startup_timeout_sec = \($x.startup_timeout_sec)" else empty end),
    (if ($x.disabled_tools // []) != [] then "disabled_tools = \($x.disabled_tools | arr)" else empty end)
  ')"
  mcp_backup_once "$config"
  setup_run codex mcp remove "$name" >/dev/null 2>&1 || true
  printf '  Add MCP %s to %s\n' "$name" "$config"
  if [[ "$SETUP_DRY_RUN" != 1 ]]; then
    mkdir -p -- "$codex_home"
    printf '\n%s\n' "$block" >> "$config"
  fi
}

shared_mcp() {
  if command -v claude >/dev/null 2>&1; then
    claude_mcp "$1" "$2"
  fi
  if command -v codex >/dev/null 2>&1; then
    if jq -n . >/dev/null 2>&1; then
      codex_mcp "$@"
    else
      printf '  Skip Codex MCP %s: jq is not installed\n' "$1"
    fi
  fi
}

# Removes an entry that earlier setups added, unless it now runs something else.
drop_mcp() {
  local name="$1" program="$2" profile config
  for profile in "${claude_profiles[@]}"; do
    config="$HOME/.claude.json"
    [[ "$profile" == personal ]] || config="$HOME/.claude-work/.claude.json"
    if command -v claude >/dev/null 2>&1 &&
      jq -e --arg name "$name" --arg program "$program" '.mcpServers[$name].command == $program' "$config" >/dev/null 2>&1; then
      mcp_backup_once "$config"
      setup_run claude_in "$profile" mcp remove -s user "$name"
    fi
  done
  if command -v codex >/dev/null 2>&1 &&
    codex mcp get "$name" --json 2>/dev/null | jq -e --arg program "$program" '.transport.command == $program' >/dev/null 2>&1; then
    mcp_backup_once "$codex_home/config.toml"
    setup_run codex mcp remove "$name"
  fi
}

# Replaced by `vein playstore`.
drop_mcp play-store play-store-mcp
shared_mcp android-studio '{"type":"http","url":"http://127.0.0.1:64342/stream"}' '{"disabled_tools":["apply_patch","create_new_file","execute_terminal_command","replace_text_in_file"]}'
shared_mcp firebase '{"type":"stdio","command":"firebase-mcp","args":["--only","crashlytics","--dir","/tmp"]}' '{"startup_timeout_sec":60}'
shared_mcp slack '{"type":"http","url":"https://mcp.slack.com/mcp"}'
shared_mcp atlassian '{"type":"http","url":"https://mcp.atlassian.com/v2/mcp"}'

## Codex rm ban
# Codex has no settings file for it: the ban is a forbidden prefix_rule, and
# Codex appends its own allow rules to the same file, so replace only our line.
codex_rules="$codex_home/rules/default.rules"
codex_rm_rule='prefix_rule(pattern=["rm"], decision="forbidden", justification="Deletion is soft only: stage files with ai-trash <repo-relative-path>... and empty the trash only when the user says so.")'
if [[ -d "$codex_home" ]] && ! grep -Fqx -- "$codex_rm_rule" "$codex_rules" 2>/dev/null; then
  [[ ! -f "$codex_rules" ]] || setup_backup "$codex_rules" copy
  printf '  Set the Codex rm rule in %s\n' "$codex_rules"
  if [[ "$SETUP_DRY_RUN" != 1 ]]; then
    mkdir -p -- "$(dirname -- "$codex_rules")"
    { grep -vF 'pattern=["rm"]' "$codex_rules" 2>/dev/null || true; printf '%s\n' "$codex_rm_rule"; } > "$codex_rules.$$.tmp"
    mv -- "$codex_rules.$$.tmp" "$codex_rules"
  fi
fi

## Dotfiles git hooks (pre-push verifies MCP sync between opencode, Claude and Codex)
if [[ "$(git -C "$SETUP_ROOT" config --local --get core.hooksPath || true)" != .githooks ]]; then
  git_config="$(git -C "$SETUP_ROOT" rev-parse --path-format=absolute --git-path config)"
  setup_backup "$git_config" copy
  setup_run git -C "$SETUP_ROOT" config --local core.hooksPath .githooks
fi

## Ghostex keeps its own managed settings; include the shared appearance.
ghostex="$HOME/.config/ghostex/ghostty/config.ghostty"
if ! grep -Fqx 'config-file = ../../ghostty/appearance' "$ghostex" 2>/dev/null; then
  if [[ -e "$ghostex" ]]; then
    setup_backup "$ghostex" copy
  fi
  printf '  Append shared Ghostty appearance to %s\n' "$ghostex"
  if [[ "$SETUP_DRY_RUN" != 1 ]]; then
    mkdir -p -- "$(dirname -- "$ghostex")"
    printf '\n# Shared with Ghostty\nconfig-file = ../../ghostty/appearance\n' >> "$ghostex"
  fi
fi

# Legacy locations are preserved rather than deleting potentially user-owned skills.
for legacy in "$HOME/.gemini/skills" "$HOME/.config/opencode/skill"; do
  if [[ -e "$legacy" || -L "$legacy" ]]; then
    printf '  Legacy skills left untouched: %s\n' "$legacy"
  fi
done
