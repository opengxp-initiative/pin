# Pin for Windows

Status: the desktop crate is written to build and run on Windows 10/11 x64. **It has never been run on Windows.** It was developed on a Mac, where the platform-neutral logic is unit-tested and the Windows-only modules (`files_windows.rs`, `listing_windows.rs`, the registry reader in `managed.rs`, the Credential Manager vault) were type-checked for `x86_64-pc-windows-msvc`. The full Tauri crate was not cross-compiled here (the MSVC SDK download used by `cargo-xwin` was unreachable), so a first Windows build may surface compile errors in the tray, window and plugin glue in `main.rs`, `menus.rs`, `shell.rs` and `quick_window.rs`. Treat everything below as untested until a Windows tester has run the checklist.

## What differs from the Mac

| Concern | Mac | Windows |
| --- | --- | --- |
| Device credential | Keychain (`security-framework`) | Credential Manager via `keyring` 3.6.3 (`credential::CredentialManager`), per user, DPAPI-protected |
| Folder grant, restart | security-scoped bookmark | the canonical path (`scope_path.rs`); accepted only if the fingerprint (path + volume serial + 128-bit file id) is unchanged, so a deleted-and-recreated or swapped folder is forgotten |
| Symlink and traversal checks | `openat` with `O_NOFOLLOW` | every path opened with `FILE_FLAG_OPEN_REPARSE_POINT`, refused if it is a reparse point (symlink, junction, mount point), then the handle's real path (`GetFinalPathNameByHandle`) must equal root + requested path (`confine.rs`); repeated after reads and before commit |
| Names | n/a | streams (`a.md:x`), device names (`CON`, `NUL`, `COM1`), trailing dot or space, wildcards are refused |
| Replacing a reviewed file | `renameatx_np(RENAME_SWAP)`, verify displaced digest, roll back | `ReplaceFileW` with a backup file, verify the backup digest, roll back with a second `ReplaceFileW`; new files use `MoveFileExW` without replace (atomic, fails if the name exists) |
| Managed configuration | `CFPreferences` forced values | registry policy keys (below) |
| `pin://` | Info.plist scheme | installer registers it; also registered at run time; `tauri-plugin-single-instance` forwards a link to the running app |
| Menu | app menu | no window menu bar; tray menu and toolbar carry the commands |
| Tray | template image in the menu bar | coloured icon in the notification area; the panel opens above the icon (below it for a top taskbar) |
| Quick prompt shortcut | Alt+Space | **Ctrl+Shift+Space** |
| Quick panel chrome | overlay title bar, buttons hidden | undecorated window |
| Main/Settings chrome | overlay title bar, traffic lights | native decorations (the overlay options are macOS-only in Tauri) |

Quick prompt shortcut: Windows reserves Alt+Space for the window system menu, PowerToys Run and other launchers commonly take it, and Ctrl+Alt+letter combinations are AltGr on many European keyboards. Ctrl+Shift+Space is the default; it is fixed for now, like the Mac one. If another program holds it the app still starts and the tray item opens the panel.

Windows has no directory-durability call. The staged file is flushed before the swap, but the directory entry is not, so "Uncertain directory durability" cannot be reported; reconciliation by digest still applies.

## Build

On Windows 10/11 with Visual Studio Build Tools (C++ workload), Rust 1.96.1 (`rustup target add x86_64-pc-windows-msvc`), Node 22 and WebView2 (preinstalled on Windows 11):

```
npm ci
npm run build --workspace @pin/web
cd apps/desktop/src-tauri
cargo test --locked
cd ..
npx --yes @tauri-apps/cli@2.13.1 build --bundles nsis,msi
```

Installers land in `apps/desktop/src-tauri/target/release/bundle/{nsis,msi}`. `tauri.windows.conf.json` is merged automatically on Windows (NSIS offers per-user or per-machine install). Always pass `--bundles`; the default `targets` list in `tauri.conf.json` names the Mac bundles.

CI: `.github/workflows/windows.yml` (manual or on desktop/web changes) runs `cargo test` on `windows-latest`, builds the unsigned NSIS and MSI installers and uploads them as the `pin-windows-unsigned` artifact. Actions are pinned by commit SHA. The real-service tests (`real_*_tests.rs`, driven by `scripts/acceptance-service.ts`) are compiled on macOS only; Windows acceptance against a disposable service is not wired yet.

To run the credential round trip on a Windows machine: `cargo test -- --ignored real_credential_manager_round_trip`.

## Managed configuration (Intune / Group Policy)

Pin reads `HKLM\SOFTWARE\Policies\Normivo\Pin` (64-bit view), and `HKCU\SOFTWARE\Policies\Normivo\Pin` when machine policy is silent.

| Value | Type | Meaning |
| --- | --- | --- |
| `ServerURL` | REG_SZ | the Pin server; shown locked in Settings |
| `AllowServerChange` | REG_DWORD (0/1) | `0` locks the server even if `ServerURL` is absent |
| `WorkspaceHint` | REG_SZ | pre-fills the workspace on sign-in (100 characters) |

Rules, all tested on the Mac: HKLM beats HKCU key by key; if HKLM sets `AllowServerChange=0` the HKCU layer is ignored completely, so a user-writable key cannot redirect a locked server; blank strings count as absent; a boolean written as text reads `1/true/yes/on` as true, and any unreadable or wrongly typed `AllowServerChange` reads as false (locked). HKCU is writable by the user, so only HKLM is a security control; use HKCU only for per-user defaults delivered by user-scope policy. In Intune use a custom OMA-URI (ADMX-backed or Win32 registry settings) or a PowerShell/registry script. An ADMX template is not shipped yet.

## Signing plan

Installers from CI are unsigned and trigger SmartScreen. The owner's decision is that Normivo signs interim Windows builds with its own code-signing certificate or Azure Trusted Signing. Plan: store the certificate (or the Trusted Signing service principal) as a protected GitHub environment secret, add a signing step in `windows.yml` before the upload, and set `bundle.windows.signCommand` (or `certificateThumbprint`) in `tauri.windows.conf.json`; sign both the installers and the executable inside them; use a SHA-256 digest and a timestamp server. Nothing is signed or published today. An EV certificate or an Azure Trusted Signing identity builds SmartScreen reputation faster than a standard certificate.

## Planned, not implemented

- Updates: `tauri-plugin-updater` with signed update manifests, pointed at the admin-pinned update channel the plan requires (an administrator-set endpoint, and the updater public key shipped in the app so only manifests signed by Normivo's update key install). Its signature is separate from Authenticode and Apple signing.
- Mac signing and notarisation from Linux CI with `rcodesign` (apple-codesign), so releases do not need a Mac runner.
- ARM64 build, ADMX template, configurable shortcut, `winget` or Microsoft Store distribution.

## Manual test checklist for a Windows tester

Use a Windows 11 x64 machine with a standard (non-admin) user and a synthetic folder of test documents. Report each as pass or fail with the screen text.

1. `cargo test` passes; installer installs per-user and per-machine; Pin starts; uninstall removes it.
2. Sign in to a test server; restart the app; the device is retained (Credential Manager entry `org.opengxp.pin.device`, visible in Control Panel); "Disconnect this PC" removes it.
3. Grant a folder; list, read, stage and write a reviewed draft (new file and replacing an existing file). Edit the destination in Notepad between approval and write: the write must be refused.
4. Create a junction (`mklink /J inside\link C:\other`) and a symlink inside the folder: they must not be listed, read or written through, including `link\file.md`. Try `file.md:stream`, `CON`, `..\x.md`, `C:\x.md`.
5. Rename the granted folder, and delete-and-recreate it: both must be detected ("select it again"); after restart the old grant must not silently reopen.
6. OneDrive "Files On-Demand" folder and a network share: note behaviour (cloud placeholders are reparse points and are expected to be refused).
7. `pin://auth/callback?...` from the browser during SSO with Pin running and not running; a second launch must focus the running window, not start a second app.
8. Tray icon: left click opens the quick panel above the icon, right click shows the menu; multi-monitor and 150% scaling; taskbar at the top and at the side.
9. Ctrl+Shift+Space opens and closes the panel; with another program holding it the app still starts.
10. Policy: set `ServerURL` and `AllowServerChange=0` in HKLM; Settings shows the server locked; set a different `ServerURL` in HKCU and confirm it is ignored; remove HKLM and confirm HKCU applies.
11. Main window has native title bar and buttons and no empty gap at the top-left; Settings and the quick panel look right.
12. SSO sign-in opens the default browser.

## Known gaps

- Web UI is shared and not yet platform aware: it shows the Mac shortcut label (`apps/web/src/quick/handoff.ts` says `⌥Space`), the toolbar keeps a 98 px left inset for traffic lights (`html.native` in `toolbar.css`), and some copy says "Mac" or "menu bar". These need a small web change.
- Cloud placeholder files and some filter drivers appear as reparse points and are refused; 8.3 short names fail closed.
- No ARM64 build, no ADMX, no signing, no auto-update, no Windows real-service acceptance run.
- File-level locking is deliberately permissive so users can keep working; protection is by identity and digest checks.
