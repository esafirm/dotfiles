#!/usr/bin/env bash
# Shared safety helpers. Source this file, do not execute it.

SETUP_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
export DOT="$SETUP_ROOT"
export SETUP_DRY_RUN="${SETUP_DRY_RUN:-0}"
export SETUP_BACKUP_DIR="${SETUP_BACKUP_DIR:-$HOME/.dotfiles-backups/$(date +%Y%m%d-%H%M%S)-$$}"
SETUP_STATE_FILE="${XDG_STATE_HOME:-$HOME/.local/state}/dotfiles/applied"

# Setup steps in run order.
SETUP_STEPS=(links t3 theme brew plugins tools)

# Repo paths whose changes mean a step must run again. Linked files are left
# out: a link already shows their current content without rerunning setup.
setup_step_paths() {
  case "$1" in
    links) printf '%s\n' setup-symlink.sh .gemini/antigravity-cli/settings.json ;;
    t3) printf '%s\n' setup-t3.sh .config/t3 ;;
    theme) printf '%s\n' themes/setup.sh ;;
    brew) printf '%s\n' setup-brew.sh ;;
    plugins) printf '%s\n' .config/herdr/setup.sh ;;
    tools) printf '%s\n' setup-tools.sh tools/sweep ;;
  esac
}

# Print `step fingerprint` for every step: a checksum of its inputs as they are
# on disk, committed or not. Prints nothing outside a Git checkout.
# One pass for all steps, because dotfiles-status --hint runs at shell start.
setup_fingerprints() {
  (
    cd -- "$SETUP_ROOT" || exit 0
    git rev-parse --git-dir >/dev/null 2>&1 || exit 0
    # Paths are fixed names without spaces, so word splitting is safe here.
    # shellcheck disable=SC2046
    files="$(git ls-files -co --exclude-standard -- $(for step in "${SETUP_STEPS[@]}"; do setup_step_paths "$step"; done) |
      sort -u | while IFS= read -r file; do [[ -f "$file" ]] && printf '%s\n' "$file"; done)"
    steps=""
    for step in "${SETUP_STEPS[@]}"; do
      for path in $(setup_step_paths "$step"); do steps="$steps$step $path"$'\n'; done
    done
    # Blob hashes come out in the order of $files. Fold each step's "blob path" lines
    # into one number. Blobs are SHA-1 already, so this only has to notice a change.
    { [[ -z "$files" ]] || printf '%s\n' "$files" | git hash-object --stdin-paths; } |
      FILES="$files" STEPS="$steps" awk '
        BEGIN {
          for (i = 32; i < 127; i++) ord[sprintf("%c", i)] = i
          nfiles = split(ENVIRON["FILES"], file, "\n")
          nsteps = split(ENVIRON["STEPS"], row, "\n")
          for (s = 1; s <= nsteps; s++) {
            if (row[s] == "") continue
            split(row[s], part, " ")
            owner[s] = part[1]; prefix[s] = part[2]
            if (!(part[1] in sum)) { order[++count] = part[1]; sum[part[1]] = 7 }
          }
        }
        {
          path = file[NR]
          for (s = 1; s <= nsteps; s++) {
            if (!(s in prefix) || (path != prefix[s] && index(path, prefix[s] "/") != 1)) continue
            line = $0 " " path
            h = sum[owner[s]]
            for (i = 1; i <= length(line); i++) h = (h * 31 + ord[substr(line, i, 1)]) % 2147483647
            sum[owner[s]] = h
          }
        }
        END { for (c = 1; c <= count; c++) printf "%s %d\n", order[c], sum[order[c]] }'
  )
}

# Record that a step was applied: `step commit[+] fingerprint date`.
# A trailing + on the commit means tracked files had uncommitted changes.
setup_record_step() {
  local step="$1" commit dirty="" fingerprint tmp
  commit="$(git -C "$SETUP_ROOT" rev-parse -q --verify --short HEAD 2>/dev/null)" || commit=-
  if [[ -n "$(git -C "$SETUP_ROOT" status --porcelain --untracked-files=no 2>/dev/null)" ]]; then
    dirty=+
  fi
  fingerprint="$(setup_fingerprints | awk -v step="$step" '$1 == step { print $2 }')"
  mkdir -p -- "$(dirname -- "$SETUP_STATE_FILE")" || return 1
  tmp="$SETUP_STATE_FILE.$$.tmp"
  {
    grep -v "^$step " "$SETUP_STATE_FILE" 2>/dev/null || true
    printf '%s %s%s %s %s\n' "$step" "$commit" "$dirty" "${fingerprint:--}" "$(date +%Y-%m-%dT%H:%M)"
  } > "$tmp" && mv -- "$tmp" "$SETUP_STATE_FILE"
}

setup_run() {
  printf '  '
  printf '%q ' "$@"
  printf '\n'
  if [[ "$SETUP_DRY_RUN" != 1 ]]; then
    "$@"
  fi
}

setup_backup() {
  local path parent mode="${2:-move}" backup directory
  # Resolve the parent, not the final link, and keep '..' out of backup paths.
  parent="$(cd -- "$(dirname -- "$1")" && pwd -P)"
  path="$parent/$(basename -- "$1")"
  backup="$SETUP_BACKUP_DIR/${path#/}"
  printf '  Back up %s -> %s\n' "$path" "$backup"
  [[ "$SETUP_DRY_RUN" != 1 ]] || return 0
  if [[ -e "$backup" || -L "$backup" ]]; then
    printf 'Backup already exists, refusing to overwrite: %s\n' "$backup" >&2
    return 1
  fi
  for directory in "$HOME/.dotfiles-backups" "$SETUP_BACKUP_DIR"; do
    if [[ -L "$directory" || ( -e "$directory" && ( ! -d "$directory" || ! -O "$directory" ) ) ]]; then
      printf 'Refusing unsafe backup directory: %s\n' "$directory" >&2
      return 1
    fi
    (umask 077; mkdir -p -- "$directory")
    chmod 700 "$directory"
  done
  (umask 077; mkdir -p -- "$(dirname -- "$backup")")
  if [[ "$mode" == copy ]]; then
    cp -pL -- "$path" "$backup"
  else
    mv -- "$path" "$backup"
  fi
}

setup_link() {
  local source="$1" target="$2"
  if [[ ! -e "$source" ]]; then
    printf '  Skip missing source: %s\n' "$source"
    return 0
  fi
  # Also covers relative links and a parent directory already linked into the repo.
  if [[ "$source" -ef "$target" ]]; then
    printf '  Already in place: %s\n' "$target"
    return 0
  fi
  if [[ -e "$target" || -L "$target" ]]; then
    setup_backup "$target"
  fi
  printf '  Link %s -> %s\n' "$target" "$source"
  if [[ "$SETUP_DRY_RUN" != 1 ]]; then
    mkdir -p -- "$(dirname -- "$target")"
    ln -s -- "$source" "$target"
  fi
}
