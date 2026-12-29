#!/usr/bin/env bash
# Reproducible release build of one Rust binary. See docs/development/supply-chain.md, "Rust".
#
#   scripts/rust/reproducible-build.sh <crate-dir> <binary> <target> <out-dir> [extra cargo build arguments]
#
# <crate-dir> is the package directory (a workspace member such as crates/pin-witness, or a standalone crate).
#
# Writes <binary>-<target>, <binary>-<target>.sha256 and <binary>-<target>.build.json to <out-dir>.
# The toolchain comes from rust-toolchain.toml and every dependency from Cargo.lock; this script removes
# what differs between builders: checkout path, Cargo home, clock, locale, incremental state and host linker.
set -euo pipefail

main() {
  cc_version=""
  [ $# -ge 4 ] || { echo "usage: $0 <crate-dir> <binary> <target> <out-dir> [cargo args]" >&2; exit 2; }
  crate_dir=$(cd "$1" && pwd -P)
  bin=$2
  target=$3
  mkdir -p "$4"
  out=$(cd "$4" && pwd -P)
  shift 4
  root=$(git -C "$crate_dir" rev-parse --show-toplevel)
  normalise_environment
  cargo build --release --locked --target "$target" --bin "$bin" --manifest-path "$crate_dir/Cargo.toml" ${1+"$@"}
  publish
}

normalise_environment() {
  export SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-$(git -C "$root" log -1 --format=%ct)}
  export TZ=UTC LC_ALL=C CARGO_INCREMENTAL=0
  export CARGO_TARGET_DIR="$crate_dir/target"
  unset RUSTFLAGS RUSTC_WRAPPER CARGO_BUILD_RUSTC_WRAPPER
  local cargo_home
  mkdir -p "${CARGO_HOME:-$HOME/.cargo}"
  cargo_home=$(cd "${CARGO_HOME:-$HOME/.cargo}" && pwd -P)
  # The last matching prefix wins, so a Cargo home inside the checkout still maps to /cargo.
  local flags=("--remap-path-prefix=$root=/pin" "--remap-path-prefix=$cargo_home=/cargo")
  # musl targets link with the toolchain's own lld and musl objects, never the host's cc and ld.
  case "$target" in *-linux-musl) flags+=("-Clinker=rust-lld") && c_compiler ;; esac
  # ld64 hashes the debug map (random rustc temp paths) into LC_UUID; -S keeps it out of the link.
  case "$target" in *-apple-darwin) flags+=("-Clink-arg=-Wl,-S") ;; esac
  # The encoded form keeps paths with spaces intact; it applies to target code, not build scripts.
  CARGO_ENCODED_RUSTFLAGS=$(IFS=$'\x1f'; echo "${flags[*]}")
  export CARGO_ENCODED_RUSTFLAGS
}

# C code in dependencies (ring) is compiled by clang for the musl target, on every builder the same way. The
# runners have no musl headers for the other architecture, so the C build is freestanding: ring supports that
# (RING_CORE_NOSTDLIBINC) and needs only clang's own headers. Pure-Rust crates never invoke it.
c_compiler() {
  local var=${target//-/_}
  export "CC_$var=clang"
  export "CFLAGS_$var=-ffreestanding -nostdlibinc -DRING_CORE_NOSTDLIBINC=1"
  cc_version=$(clang --version 2> /dev/null | head -1 || true)
}

publish() {
  local name="$bin-$target" exe=""
  case "$target" in *-windows-*) exe=".exe" ;; esac
  cp "$crate_dir/target/$target/release/$bin$exe" "$out/$name$exe"
  (cd "$out" && sha256 "$name$exe" > "$name.sha256")
  provenance "$name" "$exe" > "$out/$name.build.json"
  cat "$out/$name.sha256"
}

provenance() {
  local digest lock
  digest=$(cut -d' ' -f1 < "$out/$1.sha256")
  # A workspace member has no Cargo.lock of its own; the workspace root's lockfile is the input.
  lock=$(sha256 "$(dirname "$(cargo locate-project --workspace --message-format plain --manifest-path "$crate_dir/Cargo.toml")")/Cargo.lock" | cut -d' ' -f1)
  cat <<JSON
{
  "binary": "$1$2",
  "sha256": "$digest",
  "target": "$target",
  "commit": "$(git -C "$root" rev-parse HEAD)",
  "source_date_epoch": $SOURCE_DATE_EPOCH,
  "rustc": "$(rustc -V)",
  "cargo": "$(cargo -V)",
  "cc": "${cc_version:-none}",
  "host": "$(rustc -vV | sed -n 's/^host: //p')",
  "cargo_lock_sha256": "$lock",
  "builder": "${RUNNER_OS:-local}/${ImageOS:-unknown}/${RUNNER_ARCH:-$(uname -m)}"
}
JSON
}

sha256() {
  if command -v sha256sum > /dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

main "$@"
