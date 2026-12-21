#!/usr/bin/env bash
# Self-development loop: build, test and run THIS checkout next to the installed
# app without touching it. Written for an agent (or a person) whose terminal
# lives inside the running Iyagi app and edits Iyagi's own source.
#
#   scripts/selfdev.sh check [cargo test args…]  build daemon + fixture, run the given tests, smoke the binary
#   scripts/selfdev.sh daemon                     run the built daemon on its own data dir (foreground)
#   scripts/selfdev.sh app                        desktop app + daemon on their own data dir (tauri dev)
#   scripts/selfdev.sh env                        print the isolated paths
#
# What it isolates, and why:
#   * build output  → target/selfdev. The shared target/debug holds the daemon the dev app
#     runs; another session's build must not swap it mid-run.
#   * data          → .data/selfdev. The installed app's journals, database and sockets stay untouched.
#   * environment   → a terminal inside the app exports IYAGI_DATA_DIR, IYAGI_DAEMON_BIN,
#     IYAGI_SESSION_ID, TS_RS_EXPORT_DIR…; with them set a test run writes into the live data
#     dir or rewrites src/generated. They are all dropped here.
# It never restarts or signals the installed daemon — the terminal you are typing in is its child.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="${IYAGI_SELFDEV_TARGET:-$REPO/target/selfdev}"
DATA="${IYAGI_SELFDEV_DATA:-$REPO/.data/selfdev}"
MIN_FREE_GIB="${IYAGI_SELFDEV_MIN_FREE_GIB:-8}"

for name in $(compgen -e | grep -E '^(IYAGI_|TS_RS_|CARGO_)' | grep -vE '^(CARGO_HOME$|IYAGI_SELFDEV_)' || true); do
  unset "$name"
done
# Started from an Iyagi terminal, the shell carries the installed daemon's OpenCode plugin.
case "${OPENCODE_CONFIG_CONTENT:-}" in *opencode-session*) unset OPENCODE_CONFIG_CONTENT OPENCODE_TUI_CONFIG ;; esac
cd "$REPO"

require_disk() {
  local free_gib
  free_gib=$(df -Pk "$REPO" | awk 'NR==2 { print int($4 / 1048576) }')
  if [ "$free_gib" -lt "$MIN_FREE_GIB" ]; then
    echo "selfdev: only ${free_gib} GiB free; builds need ${MIN_FREE_GIB} GiB (IYAGI_SELFDEV_MIN_FREE_GIB)" >&2
    exit 3
  fi
}

# First run on macOS: start from an APFS clone of the shared build cache (seconds, almost no
# disk) so only this workspace's crates compile instead of every dependency.
# shortcut: other platforms compile from scratch, add `cp --reflink` when a Linux host needs it
seed_target() {
  if [ "$(uname)" = Darwin ] && [ ! -d "$TARGET/debug" ] && [ -d "$REPO/target/debug/deps" ]; then
    mkdir -p "$TARGET/debug"
    cp -c -p -R "$REPO/target/debug/deps" "$REPO/target/debug/build" \
      "$REPO/target/debug/.fingerprint" "$TARGET/debug/" 2>/dev/null || rm -rf "$TARGET/debug"
  fi
}

case "${1:-check}" in
  check)
    [ $# -gt 0 ] && shift
    require_disk
    seed_target
    export CARGO_TARGET_DIR="$TARGET" CARGO_INCREMENTAL=0 HISTFILE=/dev/null
    cargo build --locked -p iyagi-termd -p term-fixture
    if [ $# -gt 0 ]; then
      cargo test --locked "$@"
    fi
    IYAGI_SMOKE_TARGET_DIR="$TARGET/debug" python3 scripts/smoke_e2e.py
    echo "selfdev: ok — binary $TARGET/debug/iyagi-termd"
    ;;
  daemon)
    [ -x "$TARGET/debug/iyagi-termd" ] || { echo "selfdev: run \`scripts/selfdev.sh check\` first" >&2; exit 2; }
    mkdir -p "$DATA/xdg/Iyagi"
    echo "selfdev: endpoint and token under $DATA/xdg/Iyagi/runtime" >&2
    # The directory `app` uses, given by flag and not by XDG_DATA_HOME: terminals of this daemon
    # then keep your real XDG data (an OpenCode login lives there).
    exec "$TARGET/debug/iyagi-termd" --data-dir "$DATA/xdg/Iyagi"
    ;;
  app)
    require_disk
    seed_target
    mkdir -p "$DATA/xdg"
    PORT="${IYAGI_SELFDEV_PORT:-1431}"
    # Own build output and dev-server port: it runs next to a dev app started the usual way
    # (shared target/debug, port 1420). The staged sidecar in src-tauri/binaries/ is shared.
    export CARGO_TARGET_DIR="$TARGET" CARGO_INCREMENTAL=0 HISTFILE=/dev/null
    XDG_DATA_HOME="$DATA/xdg" exec npm run tauri dev -- --config \
      "{\"build\":{\"devUrl\":\"http://localhost:$PORT\",\"beforeDevCommand\":\"npm run dev:stage-daemon && npm run dev:frontend -- --config scripts/vite.webgl.config.mjs --port $PORT\"}}"
    ;;
  env)
    echo "target=$TARGET"
    echo "data=$DATA"
    ;;
  *)
    sed -n '2,10p' "${BASH_SOURCE[0]}" >&2
    exit 2
    ;;
esac
