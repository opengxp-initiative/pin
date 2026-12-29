#!/usr/bin/env bash
# Compares the release digests of two independent builds. Fails unless both builders produced the same set of
# binaries with identical SHA-256 digests.
#
#   scripts/rust/compare-digests.sh <builder-a-dir> <builder-b-dir>
set -euo pipefail

[ $# -eq 2 ] || { echo "usage: $0 <builder-a-dir> <builder-b-dir>" >&2; exit 2; }
a=$1
b=$2
report=${GITHUB_STEP_SUMMARY:-/dev/null}
failed=0

names() { (cd "$1" && ls -- *.sha256 2> /dev/null | sort); }
digest() { cut -d' ' -f1 < "$1"; }
sha256() { if command -v sha256sum > /dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

# Recompute every digest from the binary itself; a .sha256 file alone proves nothing.
for dir in "$a" "$b"; do (cd "$dir" && sha256 -c --quiet -- *.sha256) || { echo "$dir: digest file does not match its binary" >&2; exit 1; }; done

if [ "$(names "$a")" != "$(names "$b")" ] || [ -z "$(names "$a")" ]; then
  echo "The builders produced different (or no) binaries:" >&2
  diff <(names "$a") <(names "$b") >&2 || true
  exit 1
fi

{ echo "| Binary | Builder A | Builder B | Result |"; echo "|---|---|---|---|"; } >> "$report"
for file in $(names "$a"); do
  left=$(digest "$a/$file")
  right=$(digest "$b/$file")
  result=identical
  if [ "$left" != "$right" ]; then result=DIFFERENT; failed=1; fi
  echo "${file%.sha256}: $result ($left vs $right)"
  echo "| \`${file%.sha256}\` | \`$left\` | \`$right\` | $result |" >> "$report"
done
exit "$failed"
