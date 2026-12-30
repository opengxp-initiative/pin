# Pin for Windows: implementation plan

Status: draft for owner review, 16 November 2026. It replaces "Phase 2: Windows" in `multiplatform-plan.md` and builds on `docs/development/windows.md` (what differs from the Mac, the tester's checklist) and on the UX review of 16 November 2026 (kept outside this repository). Nothing in this plan authorises a public release, a store submission, a paid enrolment or a certificate purchase.

## 1. Goal

A Windows 11 user at a regulated company installs Pin from a signed installer that their IT department can deploy and lock, signs in, and works exactly as on the Mac: chat, documents, agents, review, and reviewed writes into a folder they granted. The Windows client adds no authority; the server checks every operation.

Not goals of this plan: a Microsoft Store package, automatic updates, Windows Hello as a signature method, and a phone layout. They are listed in section 9.

## 2. Where we start

Facts as of `main` on 16 November 2026:

- **The Windows code exists and has never run on Windows.** `files_windows.rs`, `listing_windows.rs`, the registry reader in `managed.rs`, the Credential Manager vault in `credential.rs`, `pin://` single-instance forwarding, the tray and the Ctrl+Shift+Space shortcut were written and type-checked on a Mac. The full Tauri crate was never compiled for Windows, so the first build will find errors in the window, tray and plugin glue.
- **The workflow exists and has never produced an installer we tested.** `.github/workflows/windows.yml` runs the Rust tests on `windows-latest` and builds unsigned NSIS and MSI installers. GitHub Actions is disabled for the source preview. See the [Windows testing checklist](../development/windows.md#manual-test-checklist-for-a-windows-tester).
- **Four changes of 16 November are Mac-tested only** and need their Windows side verified: the save panel for downloads and exports (`downloads.rs`, `saved_file.rs`), retry after a failed reviewed write (`executor.rs`), "Disconnect" revoking the device on the server first, and HTTPS trust from the operating system's certificate store (`rustls-tls-native-roots`).
- **The shared UI still speaks Mac.** 31 strings in `apps/web/src` name the Mac, the menu bar or ⌥Space; a `html.native.mac` class already separates the traffic-light inset.
- **The UX review found that the employee's first screen is close to a chat app, and that the complexity starts one click later.** Its two blocking findings are in the shared UI: reviewers are sent to an empty Review page while drafts wait elsewhere, and attaching a document fails on the default settings with an error that hides the reason. A second platform would double the testing of every screen that is about to change.
- **No Windows machine is in the loop.** Development is on Apple Silicon.

## 3. Decisions for the owner

| #   | Decision                                 | Recommendation                                                                                                                                                                                                                            | Why                                                                                                                                                           |
| --- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Fix the shared UI first, or port first   | Do work package W0 (seven UI changes) before the Windows acceptance pass; start W1 (first build) in parallel                                                                                                                              | W1 is compiler work and does not depend on screens. Acceptance on screens that are about to change is wasted.                                                 |
| D2  | Supported Windows versions               | Windows 11 (23H2 and later), x64 and ARM64. Windows 10 22H2: runs if it runs, not supported                                                                                                                                               | Windows 10 reached its end of support in October 2025 (paid extended security updates aside). A regulated company on an unsupported desktop has a finding of its own; we should not add to it.          |
| D3  | Policy registry key                      | `HKLM\SOFTWARE\Policies\OpenGxP\Pin`, and read the existing `Normivo\Pin` key as a fallback for one year                                                                                                                                  | The code says `Normivo\Pin`, `multiplatform-plan.md` says `OpenGxP\Pin` in one place and `Normivo\Pin` in another. Settle it before any customer writes a policy. |
| D4  | Installer for companies                  | MSI, per machine, silent (`msiexec /i ... /qn`), deployable with Intune and Configuration Manager. NSIS per-user installer for trials                                                                                                     | IT departments deploy MSI. A per-user installer needs no administrator and suits a design partner's first week.                                              |
| D5  | Signing                                  | Azure Trusted Signing if Normivo is eligible in its country, otherwise an OV code-signing certificate in a cloud HSM. Check eligibility first: it has been restricted by country and by how long the company has existed                     | Unsigned installers trigger SmartScreen and are blocked by many company policies.                                                                             |
| D6  | Updates                                  | None automatic in the first release. A new MSI replaces the old one through the company's software distribution; the app shows its version and says when the server expects a newer client                                                | "No auto-latest" is a product rule; in a validated environment the company decides when a client changes.                                                     |
| D7  | Window chrome                            | Native Windows title bar and caption buttons                                                                                                                                                                                              | Snap layouts, accessibility and high contrast work without code. A custom title bar is cosmetic and can follow.                                               |
| D8  | Test hardware                            | One Windows 11 ARM64 virtual machine on the development Mac for daily work, the hosted `windows-latest` runner for x64 builds and tests, and one real x64 laptop for the acceptance pass                                                  | The ARM64 machine runs x64 builds under emulation; file-system and policy behaviour should still be accepted once on real x64 hardware.                       |
| D9  | Terminal servers and virtual desktops    | Ask the first design partners whether their Windows users are on Citrix, Remote Desktop Services or Azure Virtual Desktop before W4                                                                                                       | Per-machine install, per-user credentials, the tray and a global shortcut behave differently there. If they use it, it becomes a test target, not a surprise. |

## 4. Work packages

In order. Each ends with something that can be checked.

### W0. Shared UI before a second shell

From the UX review, the changes it marks "before Windows", in its order:

1. A use case sets its preset and route; the server's own error text is shown; page errors clear on navigation (fixes the failing document upload).
2. Shorter default-screen wording, no double labels, short toasts.
3. Sentence case; platform-neutral strings through one `platformName()` helper ("this computer", "Choose folder…"); developer links hidden in release builds.
4. No horizontal shift at 1024 px; the sidebar collapses below 1100 px. Small Windows laptops are the common case.
5. One Review inbox for every kind of decision; notifications open the item.
6. One chip in the composer for assistant, model and private chat; the composer has focus after sign-in.
7. Readable model names and a "View record" link on answers.

Also decide now, even if built later, the two navigation changes the review lists (attach from the Chat composer; hide unused work modes), because Windows keyboard shortcuts and the tray menu name the same destinations.

None of these removes a control. Confirmations that are signatures, the reason on a rejection and the workspace named on a confirmation stay as they are.

Done when: the review's measurements for the employee's default screen are met (about 12 controls and 45 words, from 17 and 111), a document can be attached on default settings, and a reviewer's notification opens the waiting item. Web tests and the Mac app's tests pass.

### W1. First real build

1. Unblock a Windows build: the hosted runner once billing is fixed or the repository is public, or the ARM64 virtual machine with the MSVC build tools.
2. Compile the crate for `x86_64-pc-windows-msvc` and `aarch64-pc-windows-msvc`; fix the glue in `main.rs`, `menus.rs`, `quick_window.rs`, `shell.rs`.
3. `cargo test` on Windows, including the ignored `real_credential_manager_round_trip`.
4. Add the Windows targets to the pull-request checks, so shared code cannot drift back to Mac-only calls. Add `cargo check` for a Linux target at the same time (Phase 0 of the multi-platform plan).

Done when: both targets build in CI on every change to `apps/desktop` or `apps/web`, the Rust tests pass on Windows, and an unsigned installer starts the app on the virtual machine.

### W2. Windows shell

- **Commands without a menu bar.** Windows has no application menu. Every command of the Mac menu gets a place in the toolbar, the account menu or the tray menu, and a shortcut: Ctrl+N new chat, Ctrl+K search, Ctrl+1 to Ctrl+4 for the work modes, Ctrl+, settings, F1 help. No Ctrl+Alt combinations (they are AltGr on German keyboards).
- **Quick prompt.** Ctrl+Shift+Space stays the default and becomes configurable in Settings, with a visible message when another program holds it. Windows 11 hides tray icons in the overflow by default, so the quick prompt must also be reachable from a taskbar jump-list entry ("Quick prompt", "New chat").
- **Tray.** Left click opens the quick panel next to the icon, right click the menu; correct on a top or side taskbar, at 100 to 200% scaling, and on a second monitor.
- **Words.** "Exit" (not "Quit"), "Settings" (not "Preferences"), "this PC" where the Mac says "this Mac", "notification area" where it says "menu bar".
- **Display.** Dark and light follow the system; Windows high-contrast themes do not hide borders or focus rings; text scaling to 200% does not clip the composer or the review buttons.
- **Accessibility.** Narrator reads the composer, the send button, a finished answer and both review decisions by name; every dialog traps focus (the shared modal of 16 November) and closes with Esc where that is safe.

Done when: a person who has never seen Pin on a Mac completes sign-in, a first question, a document question and a review decision on Windows using only the keyboard, and separately with Narrator on.

### W3. Files on Windows

The file layer is the part with real risk, because its guarantees were designed around calls Windows does not have.

- Run checklist items 3 to 6 of `windows.md`: grant, list, read, stage, reviewed write of a new and of an existing file; destination edited between approval and write is refused; junctions, symlinks, alternate data streams, device names and traversal are refused; renamed and recreated folders are detected.
- **Open files.** Word and Excel hold a lock on an open document. A reviewed write to a file that is open must fail with "Close the file in Word and try again", keep the staged draft, and allow the retry added on 16 November. This case does not exist on the Mac and needs its own test.
- **Cloud folders.** OneDrive and SharePoint sync folders use placeholders that look like reparse points and are refused today. Most company documents on Windows live there. Decide and implement: accept fully downloaded files in a sync folder (the placeholder attribute says whether content is local) while still refusing links and junctions; say plainly when a file is online-only.
- Network shares, paths longer than 260 characters, names that differ only in case, and a folder on a removable drive: record the behaviour; refuse what cannot keep the guarantee.
- Antivirus and endpoint protection scan and briefly lock new files. The swap must tolerate a short sharing violation by retrying for a bounded time, then fail cleanly.
- The save panel for exports writes through a temporary file and a rename on Windows (there is no sandbox); verify that a failed save leaves nothing behind.

Done when: each case is an automated test where the hosted runner can express it, and a line in the acceptance record otherwise; the design note for the cloud-folder decision is written.

### W4. Sign-in and company IT

- Device credential in Credential Manager survives restart and sign-out of Windows; "Disconnect this PC" revokes on the server first.
- `pin://` links from the browser reach the running app; a second start focuses the first window; single sign-on opens the default browser and returns.
- **Certificates and proxies.** A server certificate from a company certificate authority in the Windows machine store is accepted; without it the connection fails. Behind a TLS-inspecting proxy the same holds with the proxy's authority. The system proxy and a proxy auto-configuration file are honoured for the native HTTPS calls as they are for the webview. There is no switch to turn verification off.
- **WebView2.** Present on Windows 11. The MSI must not download it at install time on a machine without internet: bundle the offline installer or document the dependency for IT. Record the minimum WebView2 version the UI was accepted on.
- **Managed configuration.** Ship an ADMX template with German and English ADML files for `ServerURL`, `AllowServerChange` and `WorkspaceHint`, and an Intune example. Machine policy beats user policy; an unusable managed server address fails closed.
- Terminal servers and virtual desktops, if D9 says so: per-machine install, credentials per user profile, no global shortcut conflict between sessions.

Done when: an administrator following only the written guide installs Pin silently on a clean machine, locks the server address by policy, and a standard user can sign in but cannot change it.

### W5. Packaging and signing

- MSI per machine and NSIS per user, both for x64 and ARM64, version and publisher shown correctly in "Installed apps", clean uninstall that also removes the `pin://` registration and leaves Credential Manager entries only if the user chose to keep them.
- Signing step in `windows.yml` with the key held as a protected environment secret; the installer and the executable inside it are both signed with SHA-256 and a timestamp. The release gate added on 16 November (tag on `main`, CI green) applies to Windows artefacts as well.
- A software bill of materials and the hashes of both installers are published with each build, so that an IT department can verify what it deploys.
- A `winget` manifest is prepared and not submitted.

Done when: a signed installer installs on a clean Windows 11 machine without a SmartScreen warning beyond the reputation notice for a new publisher, and the published hash matches.

### W6. Acceptance

- The twelve-point tester checklist of `windows.md`, extended by the cases of W3 and W4, run on real x64 hardware by someone who did not write the code, with pass or fail and the screen text per point.
- The real-service acceptance tests (`real_*_tests.rs`) are wired for Windows against a disposable service.
- End-to-end smoke tests of the installed app through WebDriver (`tauri-driver` supports Windows): sign in, ask, attach, review. This is the first platform where the desktop shell itself can be driven automatically; use it.
- The acceptance record states truthfully what is signed, what is not, and what was not tested.

### W7. Preview with real users

Two or three Windows users at one design partner for two weeks, on synthetic data. Collect: where they hesitated in the first five minutes, every refused file operation and whether the message told them what to do, and what their IT department needed to deploy it.

## 5. Sequence and effort

Estimates for one engineer working with agents; not measurements.

| Package                    | Effort          | Can run beside      |
| -------------------------- | --------------- | ------------------- |
| W0 shared UI               | 1.5 to 2 weeks  | W1                  |
| W1 first build             | 2 to 4 days     | W0                  |
| W2 Windows shell           | 1 week          | W3                  |
| W3 files                   | 1 to 1.5 weeks  | W2                  |
| W4 sign-in and company IT  | 1 week          | W5                  |
| W5 packaging and signing   | 3 to 5 days     | W4                  |
| W6 acceptance              | 3 to 4 days     |                     |
| W7 preview                 | 2 weeks elapsed |                     |

About six to seven working weeks to a signed private preview, of which roughly two improve the Mac app and the browser as well. Lead times for the signing certificate and for a tester's hardware come on top; start D5 and D8 in week one.

## 6. Risks

| Risk                                                                                           | What we do                                                                                                                         |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| The replace-with-backup write cannot give the Mac's guarantee under antivirus or sync software | Bounded retry, verify the displaced file's digest, fail closed and keep the draft. If acceptance shows a gap, the feature is disabled for that folder type and listed as a gap. |
| Company documents live in OneDrive, which we refuse today                                      | The cloud-folder decision in W3 is made before the preview, not after the first complaint.                                         |
| Signing eligibility or lead time                                                               | Check in week one; the preview can start unsigned on the design partner's test machines if their IT allows it in writing.          |
| WebView2 differences from Safari's engine                                                      | The browser acceptance suite already runs on Chromium; the Windows smoke tests cover the shell.                                    |
| Two shells drift apart                                                                         | Platform code only behind the existing seams (credential, scope, preferences, file commit); pull-request checks build every target. |
| The first build surfaces more than glue errors                                                 | W1 is first for that reason; its result re-estimates W2 to W4.                                                                     |

## 7. Definition of done

**Private preview:** W0 to W4 complete, an installer that IT has agreed to run (signed or explicitly accepted unsigned), the acceptance record of W6 with every failed point either fixed or listed as a known gap, and no open finding in the file layer.

**Supported release:** signed MSI for x64 and ARM64, the administrator guide with ADMX files, the preview's findings closed or listed, a published support statement (Windows versions, WebView2 minimum, what is not supported), and the owner's decision to release.

## 8. What stays the same

The server contract, the records, the review and signature rules and the vocabulary are those of the Mac app and the browser. If Windows needs a change to a record (for example because the file commit reports a different kind of uncertainty), that change is made in the server contract first and applies to every client.

## 9. Later, not in this plan

Automatic updates through an administrator-pinned channel; Microsoft Store and MSIX; Windows Hello as a device-bound method for fresh authentication (waits for the device-key design in the multi-platform plan); toast notifications (need a push or polling design shared with the other clients); a custom title bar.
