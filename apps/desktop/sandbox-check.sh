#!/bin/sh
# Runs the native tests that touch the operating system (Keychain, security-scoped bookmarks, files in the
# app container) inside the App Sandbox: the test binary is wrapped in a throwaway bundle and ad-hoc signed
# with Entitlements.plist first. No Apple account or identity is used. Run from the repository root.
set -eu
manifest=apps/desktop/src-tauri/Cargo.toml
entitlements=$(pwd)/apps/desktop/src-tauri/Entitlements.plist
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

binary=$(cargo test --locked --no-run --message-format=json --manifest-path "$manifest" 2>/dev/null |
  sed -n 's/.*"executable":"\([^"]*\)".*/\1/p' | tail -1)
bundle="$work/PinSandboxCheck.app"
mkdir -p "$bundle/Contents/MacOS"
cp "$binary" "$bundle/Contents/MacOS/check"
cat >"$bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>org.opengxp.pin.sandbox-check</string>
  <key>CFBundleExecutable</key><string>check</string>
  <key>CFBundleName</key><string>PinSandboxCheck</string>
  <key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
PLIST
codesign --force --sign - --entitlements "$entitlements" "$bundle"
codesign -d --entitlements - "$bundle" 2>&1 | grep -q 'app-sandbox' || {
  echo "Sandbox entitlement missing from the signed test bundle" >&2
  exit 1
}
"$bundle/Contents/MacOS/check" --include-ignored --test-threads=1 \
  scope_os:: real_keychain_round_trip app_file:: server_store:: bookmarks::
