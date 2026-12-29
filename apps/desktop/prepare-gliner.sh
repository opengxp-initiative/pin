#!/bin/bash
# Stage from an offline cache. Nothing is downloaded by Pin or by this script.
set -euo pipefail
cd "$(dirname "$0")/src-tauri"
models="${1:?Pass an absolute cache directory with ort.tgz and gliner/}"
test "${models:0:1}" = /
dest=target/pii
mkdir -p "$dest/ort" "$dest/gliner"
verify() {
  printf '%s  %s\n' "$1" "$2" | shasum -a 256 -c -
}
verify 8ddca23f532b9d4fbb279ba9b08dab6c0ac94fdc9aec2eb44a1db7049216c043 "$models/ort.tgz"
tar -xzf "$models/ort.tgz" -C "$dest/ort" --strip-components=1
cp "$dest/ort/lib/libonnxruntime.1.32.0.dylib" "$dest/libonnxruntime.1.dylib"
cp "$models/gliner/tokenizer.json" "$models/gliner/model_q4.onnx" "$dest/gliner/"
verify 914bd3c8fb7b525af9e23b60d0ec7b1248ddb2b99014efd9c02ebeb022f8cab7 "$dest/gliner/tokenizer.json"
verify 61b3eb400693ab2a37764d3f5b2c898fbd7e192b7931f546fd3585fc15b9e8c1 "$dest/gliner/model_q4.onnx"
