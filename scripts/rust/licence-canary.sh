#!/usr/bin/env bash
# Proves the cargo-deny licence gate. A throwaway crate whose dependencies carry banned licences must be
# rejected, naming every banned licence; the same crate with an MIT dependency must pass, so a rejection
# comes from the policy and not from a broken harness. Offline: the dependencies are local path crates.
#
#   scripts/rust/licence-canary.sh [deny.toml]
set -euo pipefail

BANNED=(GPL-2.0-only GPL-3.0-or-later LGPL-2.1-or-later AGPL-3.0-only MPL-2.0 SSPL-1.0 BUSL-1.1 RPL-1.5)

main() {
  config=$(cd "$(dirname "${1:-deny.toml}")" && pwd -P)/$(basename "${1:-deny.toml}")
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT

  canary "$work/control" MIT
  if ! deny "$work/control"; then
    cat "$work/control/deny.json" >&2
    fail "the control crate (MIT only) was rejected: the canary harness is broken"
  fi
  canary "$work/banned" "${BANNED[@]}"
  deny "$work/banned" && fail "cargo-deny accepted dependencies under ${BANNED[*]}"
  for licence in "${BANNED[@]}"; do
    grep '"code":"rejected"' "$work/banned/deny.json" | grep -q "\"$licence\"" ||
      fail "cargo-deny failed, but did not reject $licence"
    echo "rejected as required: $licence"
  done
  echo "licence gate verified: ${#BANNED[@]} banned licences rejected, MIT control accepted"
}

# A crate depending on one path crate per licence.
canary() {
  local dir=$1 i=0
  shift
  mkdir -p "$dir/src" && : > "$dir/src/lib.rs"
  {
    manifest licence-canary Apache-2.0
    echo "[dependencies]"
    for licence in "$@"; do
      i=$((i + 1))
      mkdir -p "$dir/dep$i/src" && : > "$dir/dep$i/src/lib.rs"
      manifest "dep$i" "$licence" > "$dir/dep$i/Cargo.toml"
      echo "dep$i = { path = \"dep$i\" }"
    done
    echo "[workspace]"
  } > "$dir/Cargo.toml"
  cargo generate-lockfile --offline --manifest-path "$dir/Cargo.toml" 2> /dev/null
}

manifest() {
  printf '[package]\nname = "%s"\nversion = "0.1.0"\nedition = "2021"\nlicense = "%s"\n' "$1" "$2"
}

# cargo-deny 0.20.2 takes --config before `check` in its Linux release build (CI) and after it in its macOS build.
deny() {
  local args=(--format json --locked --offline --manifest-path "$1/Cargo.toml")
  if cargo deny check --help 2> /dev/null | grep -q -- '--config'; then
    cargo deny "${args[@]}" check --config "$config" licenses 2> "$1/deny.json"
  else
    cargo deny "${args[@]}" --config "$config" check licenses 2> "$1/deny.json"
  fi
}

fail() {
  echo "licence canary: $*" >&2
  exit 1
}

main "$@"
