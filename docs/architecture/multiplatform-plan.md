# Pin on every platform: multiplatform plan

Status: proposal for owner review, 4 October 2026. Nothing here is built yet. It extends the desktop row of `implementation-plan.md` Section 2 ("macOS first, Windows second, Linux/Omarchy later") with mobile, and fixes what must be decided now versus built later. No public release, store submission, paid enrollment or certificate purchase is authorized by this document.

## Goal

Pin is used in a browser and in installed apps on every common platform:

| Platform | Client | Role |
| --- | --- | --- |
| Web browser | `apps/web` | Baseline. Every feature except local folder grants. Always first to receive a feature. |
| macOS | `apps/desktop` (Tauri 2) | Reference native client: folder grants, reviewed file writes, menu-bar quick prompt. |
| Windows 10/11 | `apps/desktop` | Same role as macOS. |
| Debian, Fedora | `apps/desktop` | Same role as macOS. |
| Omarchy (Arch + Hyprland) | `apps/desktop` | Same role, packaged and tuned for a tiling Wayland desktop. |
| iOS / iPadOS | `apps/mobile` (Tauri 2 mobile) | Companion: chat, approvals, notifications, share-to-Pin, run status, evidence reading. |
| Android | `apps/mobile` | Same role as iOS. |

Installed clients support adoption: they are always one click or keystroke away, notifications reach the reviewer, and the device itself can hold credentials and folder access. They add no authority. The server checks authority on every operation, from every client, exactly as for the browser.

## Principles

1. **One UI.** All clients render the shared React build. Platform code covers only what a webview cannot do: credentials, file access, managed configuration, notifications, window and shell integration.
2. **One contract per seam, one implementation per OS.** Each OS-specific behaviour sits behind a small interface that the macOS client already has (`Vault`, `Scope`, `Preferences`, file commit). A new platform adds an implementation, not a new design.
3. **Same guarantees or an explicit gap.** A platform that cannot meet an invariant (for example atomic verify-then-replace) gets a redesigned mechanism or the feature is disabled there and listed as a gap. Never a weaker silent substitute.
4. **Web first.** A feature ships in the browser before or with the native clients, so no customer depends on a store or installer to use it.
5. **No auto-latest updates.** Updates come from the store or from signed, admin-controlled package channels, as for macOS.

## Platform seams

| Seam | macOS (built) | Windows | Debian / Fedora | Omarchy | iOS / iPadOS | Android |
| --- | --- | --- | --- | --- | --- | --- |
| Device credential | Keychain | Credential Manager (DPAPI) | Secret Service (gnome-keyring / KWallet) | Secret Service; check a provider runs, refuse to pair otherwise | Keychain (Secure Enclave key for fresh auth) | Keystore (StrongBox where present) |
| Folder access | Security-scoped bookmarks | Stored path (no sandbox); server grant stays the authority | Stored path | Stored path | Later: document picker, security-scoped URL (same `NSURL` API as macOS) | Later: Storage Access Framework, persisted URI permission |
| Safe read / reviewed write | `openat`, `O_NOFOLLOW`, `linkat`, `renameatx_np(RENAME_SWAP)` | **Redesign**: handle-relative opens refusing reparse points and junctions; compare-and-commit without an atomic swap | `renameat2(RENAME_EXCHANGE)`; fail closed on filesystems without it | Same as Debian | Later, via file coordinator | Later, via `DocumentsContract` |
| Managed configuration | Forced `CFPreferences` (MDM profile) | `HKLM\SOFTWARE\Policies\OpenGxP\Pin` + ADMX template (GPO / Intune) | Root-owned `/etc/pin/policies/managed.json` | Same | Managed app configuration (`com.apple.configuration.managed`) | Managed configurations (`RestrictionsManager`) |
| Fresh authentication | Password | Password, then device key + Windows Hello | Password | Password | Device key + Face ID / Touch ID | Device key + BiometricPrompt |
| Notifications | In-app | Toast | libnotify | mako (via libnotify) | APNs through a push relay | FCM through a push relay; UnifiedPush optional |
| Quick prompt | ⌥Space, menu-bar item | Ctrl+Space (configurable), notification-area icon | X11: plugin shortcut. Wayland: GlobalShortcuts portal, else a `pin --quick` command | `pin --quick` bound in `hyprland.conf`, Waybar tray, float/pin window rules | Share sheet, widget later | Share target, quick-settings tile later |
| Window chrome | Overlay title bar, traffic lights | Native or drawn caption buttons | GTK decorations | Undecorated, compositor-managed | Full screen, safe areas | Full screen, edge-to-edge insets |
| Webview | WKWebView | WebView2 (Chromium) | WebKitGTK 4.1 | WebKitGTK 4.1 | WKWebView | Android System WebView (Chromium) |
| Packaging | `.app`, DMG; App Store prepared | MSI and NSIS; MSIX for Store later | `.deb`, `.rpm` | `PKGBUILD` (private repo first, AUR only if publishing is authorized) | IPA via TestFlight / App Store | APK for private demos; AAB for Play |
| Signing | Ad hoc now; Developer ID / App Store with enrollment | Authenticode (Azure Trusted Signing or OV certificate) | GPG-signed apt / rpm repositories | GPG-signed pacman repository | Apple Developer Program | Play App Signing; own upload key |
| Updates | App Store | Store or signed MSI channel | apt / dnf repository | pacman repository | App Store | Play / managed Google Play |

### Managed configuration contract

All platforms use the same keys and semantics, so one admin guide covers all of them:

- `ServerURL` (string): wins over the user's choice and locks it.
- `AllowServerChange` (boolean, default true): `false` locks whichever server is set.
- `WorkspaceHint` (string, at most 100 characters).

Only values from an administrator-controlled source count: forced MDM preferences, the HKLM policy key, a root-owned policy file that is not group- or world-writable, or managed app configuration. A user-writable source can never lock or redirect the app. An unusable managed `ServerURL` fails closed, as on macOS. The key schema is checked in by a test on every platform.

## Mobile scope

The phone is a companion, not a second desktop. In the first mobile release:

- **In scope:** sign-in and server onboarding (QR code or `pin://connect` link from the web app), chat with history and cancel, run and agent status, Gate decisions where policy allows them (see below), notifications, share-to-Pin for documents and text (with a disclosure that content goes to the server), reading evidence and citations.
- **Out of scope for the first release:** local folder grants and reviewed file writes, administration screens, model registry editing, offline drafting.

Phone UI is built in `apps/web` as a real small-screen layout (tab bar instead of sidebar, single-column review, sheets for detail), so phone browsers get it too. The existing 760 px breakpoints are a start, not a phone layout.

### Decisions on mobile approvals

Substantive review (implementation plan Section 5) means the approver saw what they approved. A long DOCX diff on a phone may not meet that. Therefore:

- Each Gate kind has a server-side policy for which device classes may decide it. The device class comes from the server-verified paired-device record, never from a client claim.
- Default (owner decision, 4 Oct 2026): phones **may** decide every Gate kind; approving on a phone should help people when done right. Admins can restrict any Gate kind per device class and per use case on the server (e.g. "controlled-document decisions: desktop and web only"). A phone review still shows the full diff and requires scrolling through it before the decision buttons enable.
- The decision record names the device class and device ID, like any other fresh-auth evidence.

## Decide now, build later

Settle what changes contracts and records early; build platform surfaces once the Mac UI is stable, so UI changes are not repeated across five webviews.

### Phase 0: now (contract work, no new installers)

1. **Platform split in `apps/desktop`.** Apple crates become `[target.'cfg(target_os = "macos")'.dependencies]`; macOS implementations move to `src/platform/macos/`; shared code has no `cfg`. Mac behaviour unchanged, Mac tests stay green.
2. **Linux compile check.** `cargo check` for `x86_64-unknown-linux-gnu` in a container on every change, so shared code cannot drift back to Apple-only calls.
3. **Windows commit spike (1 to 2 days).** Can verify-then-replace keep "destination edited after approval blocks commit" without an atomic swap? Output: a design note. If the answer changes staging, verification or reconciliation records, change the server contract now.
4. **Device-key fresh authentication design.** Password reauthentication is poor on phones. Proposal: at pairing the device registers a public key held in Secure Enclave / Keystore / TPM, gated by biometrics; fresh auth is a signature over a server challenge bound to the decision. Passkeys (WebAuthn) are the browser counterpart, but native webviews need associated domains fixed at build time, which runtime-chosen self-hosted servers cannot provide; the spike decides whether passkeys cover native clients or only the browser.
5. **Push design.** APNs and FCM accept pushes only from the key holder, so self-hosted servers need a Normivo push relay. Payloads carry only an opaque event ID; lock-screen text is generic ("Approval requested"); the app fetches content from the customer's server. The relay sees device tokens and timing, which is disclosed. Customers who forbid the relay get in-app refresh only. Needs a written privacy note before it is built.
6. **Gate device-class policy** (above) in the policy schema.
7. **Managed configuration contract** (above) written down and tested on macOS.

### Phase 1: Mac final and polished

Continue the current Mac work. Phase 0 keeps every change portable.

### Phase 2: Windows

The detailed plan is `windows-app-plan.md` (16 November 2026); it supersedes the summary below where they differ.

Status: implemented in code, never run on Windows. Credential Manager, a handle-checked file layer (no `openat` on Windows: reparse points refused, real path compared with the root, `ReplaceFileW` with a verified backup for replacement), registry policy under `HKLM\SOFTWARE\Policies\Normivo\Pin` with HKLM over HKCU, `pin://` with single-instance forwarding, notification-area tray, Ctrl+Shift+Space quick prompt, native window chrome, and an unsigned NSIS and MSI build in `.github/workflows/windows.yml`. Still to do: a Windows 11 test pass (checklist in `docs/development/windows.md`), the ADMX template, Authenticode signing (Normivo certificate or Azure Trusted Signing), ARM64, `tauri-plugin-updater` with signed manifests for the admin-pinned update channel, and Mac signing and notarisation from Linux CI with `rcodesign`. Windows is first among the new desktops because most enterprise and GxP desks run it.

### Phase 3: iOS and Android

`apps/mobile` as a Tauri 2 mobile project with the shared UI and native plugins for Keychain/Keystore, biometrics, push, share sheet and managed configuration. Shared Rust (server URL normalisation and health check, credential trait, managed configuration keys) moves into a workspace crate only once mobile actually reuses it. Simulators and devices on this Mac cover the development loop. Phone layout in `apps/web` lands first.

**Native fallback.** Tauri mobile is younger than Tauri desktop. Switch a platform to a native SwiftUI or Kotlin shell around the same API only on a demonstrated failure: scrolling, keyboard or text input that cannot be fixed in the webview; a required native API without a workable plugin; or an App Review rejection under guideline 4.2 (minimum functionality). The native features above (biometric approvals, push, share sheet) are the answer to 4.2 and must be real.

### Phase 4: Debian and Fedora

Secret Service, `renameat2` commit, `/etc` policy file, libnotify, AppIndicator tray (stock GNOME needs an extension; the window works without it), Wayland shortcut via portal with a command fallback, `.deb` and `.rpm` built on the oldest supported glibc, signed repositories. UI checked on WebKitGTK, which lags Safari and Chromium.

### Phase 5: Omarchy

`PKGBUILD`, Hyprland window rules for the quick prompt (float, pin, centre), `pin --quick` binding documented for `hyprland.conf`, Waybar tray, mako notifications, a check that a Secret Service provider runs. Omarchy targets x86_64; testing needs x86 hardware (emulation on Apple Silicon is slow).

Phases 4 and 5 are cheap after Phase 0 because Linux shares the POSIX file code; they can move ahead of Phase 3 if a customer asks.

## Acceptance per platform

Every native client repeats the M3 checks from the implementation plan on its own OS, on real hardware or a VM, and records the result manually:

- traversal, symlink, junction, expiry, wrong-device and wrong-run requests denied (desktop clients);
- destination edited after approval blocks commit (desktop clients);
- revocation takes effect;
- install, launch, login, reconnect and the document or approval flow work end to end;
- managed configuration locks and fails closed;
- signing and update channel status recorded truthfully (unsigned is reported as unsigned).

Mobile adds: notification payloads contain no content (checked on the relay and the device); a Gate kind not allowed for phones is refused by the server even when the client sends the request; biometric fresh auth binds to the decision record; share-to-Pin shows the disclosure before upload.

The browser client runs the existing acceptance suite on current Chrome, Edge, Safari and Firefox, plus a phone-width pass on Safari iOS and Chrome Android.

## Owner decisions (4 October 2026)

These decisions take precedence over the proposals above.

1. **Identity: several alternatives, no home-built protocol code.**
   - Enterprise SSO via OpenID Connect, using the OpenID-certified relying-party library [`openid-client`](https://npmjs.com/package/openid-client), with Authorization Code + PKCE.
   - Provider presets for **Microsoft Entra ID**, **Google** (Workspace and Google accounts, for startups and smaller organisations) and generic OIDC (Okta, Keycloak, Zitadel, Authentik).
   - Several providers per workspace are allowed. Admins choose invite-only or just-in-time provisioning restricted to verified email domains, and can map IdP groups to Pin roles.
   - Local password accounts remain as an admin-controlled option, plus a break-glass admin.
   - SAML and SCIM provisioning come later, on enterprise demand.
2. **Fresh authentication for SSO users.** Approvals use OIDC step-up: `prompt=login` and `max_age=0`. The server checks `auth_time`, and `acr`/`amr` where the IdP asserts MFA, and binds the result to one decision nonce. Device-bound keys (passkeys/WebAuthn on the web; Secure Enclave, Keystore or Windows Hello in apps) follow as a second method once the spike settles the passkey-domain question for self-hosted servers.
3. **Push: admin-configurable providers.**
   - **Web Push (VAPID, fully self-hosted)** for browsers and installed PWAs.
   - **UnifiedPush/ntfy** (self-hostable) for Android.
   - **The customer's own APNs/FCM credentials** for organisations that build and sign their own white-label apps.
   - **The Normivo push relay** for the official store apps, as part of Normivo's commercial offering.
   
   Every channel carries only an opaque event ID and generic text; content is fetched from the customer's server. With no channel configured there is no push, and in-app updates continue.
4. **Phone approvals** are allowed by default and admin-restrictable per Gate kind and device class (see above).
5. **Signing and distribution.** Long term, an open-source foundation publishes the official apps. Until then **Normivo** signs and publishes interim builds: the Apple Developer Program (macOS and iOS) and Windows code signing (Azure Trusted Signing or an OV certificate). This needs the owner's go-ahead per enrolment; this document authorises nothing.

## Accounts, costs and owner decisions

None of these are assumed. Each is an owner decision before the matching release step:

| Item | Needed for | Note |
| --- | --- | --- |
| Apple Developer Program | Developer ID, notarization, Mac App Store, TestFlight, App Store | One membership covers macOS and iOS. A free account can only side-load to own devices for short periods. |
| Windows code signing | SmartScreen-clean installers | Azure Trusted Signing or an OV certificate. |
| Google Play Console | Play and managed Google Play | Use an organization account; new personal accounts must run a closed test with external testers before production. |
| Push relay hosting | iOS and Android notifications | A Normivo-operated service; needs the privacy note from Phase 0. |
| Package repositories | Debian, Fedora, Omarchy updates | GPG key custody and hosting. |
| Minimum versions | Support policy | Proposal: macOS 12, Windows 10 22H2 and 11, Debian 12, Fedora 40, current Arch, iOS 17, Android 10. |

## Rough effort

Estimates, not measurements, for one engineer with agents:

| Phase | Estimate |
| --- | --- |
| 0: split, Linux check, three design notes | 1 week |
| 2: Windows | 3 to 4 weeks |
| 3: iOS and Android, including phone layout, push relay and device-key fresh auth | 5 to 7 weeks |
| 4: Debian and Fedora | 1 to 2 weeks |
| 5: Omarchy | a few days |

Signing, store review and enrollment lead times come on top.

## Not planned

Flatpak and Snap (sandbox portals complicate folder grants; revisit on demand), ChromeOS beyond the Android app, watchOS and Wear OS, fully offline clients (a separate record and reconciliation design, as in the implementation plan).
