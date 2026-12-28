#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/setup-common.sh"
[[ $# -eq 0 ]] || { printf 'Use ./setup.sh --only tools for options such as --dry-run.\n' >&2; exit 2; }

# cf is the Cloudflare CLI that the cf-cli skill drives. The package also installs
# it as `cloudflare`, which Cloud Foundry's own `cf` does not.
if command -v cloudflare >/dev/null 2>&1; then
    printf '  Already installed: cf\n'
elif command -v npm >/dev/null 2>&1; then
    setup_run npm install -g cf
else
    printf 'Skip cf: it needs npm.\n'
fi

# sweep is TypeScript compiled to one native binary by scriptc, installed to
# ~/.local/bin/sweep. Building needs Node 24 or later and clang.
SWEEP="$SETUP_ROOT/tools/sweep"

if [[ "$(uname -s)" != Darwin ]]; then
    printf 'Skip sweep: it is for macOS.\n'
    exit 0
fi
node_major=0
if command -v node >/dev/null 2>&1; then
    node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || printf 0)"
fi
if (( node_major < 24 )); then
    printf 'Skip sweep: building it needs Node 24 or later (found %s).\n' "${node_major/#0/none}"
    exit 0
fi
if ! command -v clang >/dev/null 2>&1; then
    printf 'Skip sweep: building it needs clang (xcode-select --install).\n'
    exit 0
fi

# A selected Xcode can be older than the Command Line Tools SDK, and its linker
# then fails on libSystem.tbd. Prefer the Command Line Tools toolchain.
if [[ -z "${DEVELOPER_DIR:-}" && -d /Library/Developer/CommandLineTools ]]; then
    export DEVELOPER_DIR=/Library/Developer/CommandLineTools
fi

setup_run npm --prefix "$SWEEP" ci --no-audit --no-fund
setup_run npm --prefix "$SWEEP" run install-bin
