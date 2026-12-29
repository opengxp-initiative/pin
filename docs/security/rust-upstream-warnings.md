# Rust upstream warnings — reviewed 14 December 2026

Pin now uses Tauri 2.13.1, tauri-build 2.8.1 and the 2.9.0 dialog plugin with rfd 0.18. The desktop lockfile resolves only GLib 0.22.11, above the 0.20.0 fix for [RUSTSEC-2024-0429](https://rustsec.org/advisories/RUSTSEC-2024-0429.html). The old proc-macro-error dependency is also gone. The dialog plugin requires Rust 1.94 or later. CI and local builds pin 1.96.1.

The full RustSec audit retains three Linux D-Bus maintenance warnings. The locked graph contains zero reachable findings for each supported target. This checks dependencies and does not substitute for operating-system acceptance tests.

| Advisory | Locked package | Dependency path | Disposition |
| --- | --- | --- | --- |
| [RUSTSEC-2026-0371](https://rustsec.org/advisories/RUSTSEC-2026-0371.html) | zbus_names 4.3.4 | single-instance plugin → its Linux-only zbus 5 backend | Standalone crate merged into zbus 6; no patched standalone version. Windows uses the plugin's Win32 backend. Excluded from shipped targets; Linux desktop builds blocked. |
| [RUSTSEC-2026-0370](https://rustsec.org/advisories/RUSTSEC-2026-0370.html) | zvariant 5.15.0 | single-instance plugin → its Linux-only zbus 5 backend | Standalone crate merged into zbus 6; no patched standalone version. Excluded from shipped targets; Linux desktop builds blocked. |
| [RUSTSEC-2026-0372](https://rustsec.org/advisories/RUSTSEC-2026-0372.html) | zvariant_derive 5.15.0 | Linux zbus → zvariant's macro crate | Macro functionality moved into zbus 6. Excluded from shipped targets; Linux desktop builds blocked. |

## Enforced controls

`npm run audit:desktop` replaces the previous bare Cargo audit invocation in CI:

1. Run the complete RustSec audit and save its unfiltered JSON report in `sbom/pin-desktop-audit.json`, uploaded with the existing SBOM artifact.
2. Fail on any vulnerability in the entire lockfile, regardless of platform.
3. Resolve Cargo's locked dependency graph separately for `aarch64-apple-darwin`, `x86_64-apple-darwin` and `x86_64-pc-windows-msvc`.
4. Fail if any RustSec finding, including an unmaintained or unsound warning, is reachable from the desktop root in any shipped target. Match both package name and version, traverse transitive/build dependencies, and fail on incomplete graphs.
5. Keep all cross-platform warnings visible in CI output. There is no allowlist of advisory IDs; newly reachable findings fail automatically.

`apps/desktop/src-tauri/build.rs` explicitly rejects targets other than macOS and Windows. Linux desktop support was already unfinished (the native folder backend is implemented only for those two operating systems); it cannot now be mistaken for an accepted build while these dependencies remain. Linux **server containers** are unaffected.

## Before supporting Linux

Migrate the D-Bus dependencies to a supported stack, add Linux to the audit matrix and test native authorization and integration before removing the build restriction. Recheck the full lockfile and target graphs on every update. The 14 December Mac desktop test run passed 123 tests with 12 ignored.
