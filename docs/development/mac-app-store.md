# Pin for Mac: Mac App Store readiness

Status: the app is built to be App Store compatible. Nothing here has been signed with a real identity, uploaded or submitted, and no Apple Developer enrollment is assumed. No public release is authorized.

## What is in place

| Area | State |
| --- | --- |
| Private API | None. `macOSPrivateApi` and the `macos-private-api` cargo feature are removed. The quick prompt is an opaque decorated window with an overlay title bar and its three buttons hidden through public AppKit API (`src/quick_window.rs`). |
| App Sandbox | `apps/desktop/src-tauri/Entitlements.plist`, wired into `bundle.macOS.entitlements`. The default build is sandboxed. A sandboxed ad-hoc build launches (container `~/Library/Containers/org.opengxp.pin` is created). |
| Folder access | Security-scoped bookmarks, public Foundation API (`src/bookmarks.rs`, `src/scope_os.rs`, `src/restore.rs`). Design in `apps/desktop/README.md`. |
| Runtime server | Chosen in the app, stored in the container, optionally managed by MDM (`src/server_*.rs`, `src/managed.rs`). No compile-time server. |
| Info.plist | `LSApplicationCategoryType=public.app-category.productivity`, `ITSAppUsesNonExemptEncryption=false`, copyright string, `LSMinimumSystemVersion=12.0` (`Info.plist` merged by Tauri, `bundle.copyright`, `bundle.macOS.minimumSystemVersion`). |
| Privacy manifest | `PrivacyInfo.xcprivacy`, copied to `Contents/Resources` (`bundle.macOS.files`). |
| Updates | None in the app. The App Store delivers updates; there is no updater, sidecar or downloaded code. |

### Entitlements and why

| Key | Why |
| --- | --- |
| `com.apple.security.app-sandbox` | Required for the Mac App Store. |
| `com.apple.security.network.client` | Outgoing HTTPS to the Pin server (and loopback HTTP for development). The app opens no listener, so `network.server` is not requested. |
| `com.apple.security.files.user-selected.read-write` | The open panel grants one document folder at a time; reviewed drafts are written back into it. |
| `com.apple.security.files.bookmarks.app-scope` | Lets a granted folder be reopened after a restart through a security-scoped bookmark. |

No other entitlement is requested. Checked:

- **Keychain.** Paired-device credentials use generic-password items in the app's own Keychain. `keychain-access-groups` is not needed. `apps/desktop/sandbox-check.sh` wraps the test binary in a throwaway bundle, signs it ad hoc with `Entitlements.plist` and runs `real_keychain_round_trip_without_extra_entitlements`, the bookmark create/resolve/stop tests and the container-file tests inside the sandbox: all pass. Re-check once on a build signed with the real team (see "First build with the real identity").
- **Global shortcut.** `tauri-plugin-global-shortcut` registers ⌥Space through Carbon `RegisterEventHotKey`. That needs no entitlement and no Accessibility permission, and Apple allows it in the App Store. The crate also contains a `CGEventTap` path, but only for media keys, which Pin never registers. If another app owns the shortcut, registration fails quietly and the menu-bar item still opens the quick prompt.
- **Managed preferences.** `CFPreferencesCopyAppValue` on the app's own domain needs no entitlement.
- **Outside the sandbox.** Nothing reads outside the container except folders the user selects.

### Privacy manifest

No tracking, no collected data types, no tracking domains. Required-reason APIs declared:

| Category | Reasons | Use |
| --- | --- | --- |
| `NSPrivacyAccessedAPICategoryFileTimestamp` | `3B52.1`, `C617.1` | `stat` on files in folders the user granted, and on the app's own container files. |
| `NSPrivacyAccessedAPICategoryUserDefaults` | `CA92.1` | `CFPreferences` read of the app's own domain (managed server setting). |
| `NSPrivacyAccessedAPICategorySystemBootTime` | `35F9.1` | Monotonic clock (`Instant`, tokio timers) to measure elapsed time inside the app. |

If a dependency update adds a required-reason API, App Store Connect warns on upload; update the manifest then.

### Export compliance

`ITSAppUsesNonExemptEncryption` is `false`: Pin uses only standard TLS from the operating system and rustls to talk to the user's server, and no proprietary cryptography. Whether that is the correct declaration for OpenGxP, and whether any annual self-classification is due, is the owner's export-compliance decision. Change the key if the answer differs.

## Managed server configuration (MDM)

Preference domain `org.opengxp.pin`, delivered by an MDM configuration profile (Custom Settings, or `com.apple.ManagedClient.preferences`). Only forced (managed) values count.

| Key | Type | Effect |
| --- | --- | --- |
| `ServerURL` | string | The Pin server. Wins over the user's choice and is shown read-only as "Managed by your organization". Must be HTTPS (loopback HTTP is accepted for lab use). An invalid value fails closed. |
| `AllowServerChange` | boolean | `false` locks the server even when `ServerURL` is not delivered. Default `true`. |
| `WorkspaceHint` | string | Optional label returned with the configuration. Not authority. |

Example payload content:

```xml
<dict>
  <key>PayloadType</key><string>org.opengxp.pin</string>
  <key>PayloadIdentifier</key><string>com.example.pin.settings</string>
  <key>PayloadUUID</key><string>REPLACE-WITH-A-UUID</string>
  <key>PayloadVersion</key><integer>1</integer>
  <key>ServerURL</key><string>https://pin.example.com</string>
  <key>AllowServerChange</key><false/>
</dict>
```

## What needs the owner's Apple Developer account

Not done, and not attempted here:

1. Enroll in the Apple Developer Program and create the App ID `org.opengxp.pin` (explicit, not wildcard) with the App Sandbox capability.
2. Create the signing identities in Certificates, Identifiers & Profiles:
   - **Apple Distribution** (application signing; older Keychain name "3rd Party Mac Developer Application"),
   - **3rd Party Mac Developer Installer** (package signing; newer name "Mac Installer Distribution").
3. Create a **Mac App Store Connect** provisioning profile for `org.opengxp.pin` and download it.
4. Create the app record in App Store Connect (name, SKU, category Productivity), a privacy policy URL, the App Privacy answers (no data collected by the app itself; the user's own server stores their data, which should be explained), screenshots and age rating.
5. Provide App Review with a reachable demo server and credentials in the review notes. Without a server the app only shows "Connect to Pin", which review treats as non-functional (Guideline 2.1).
6. Decide the export-compliance answer, the copyright holder (currently "OpenGxP Initiative") and the build version scheme.

## Distribution build (documented, not executed)

Run on a Mac that holds the identities. Replace the placeholders.

1. Signing entitlements. A Mac App Store build needs the team and application identifiers in the signature in addition to `Entitlements.plist`. Copy `Entitlements.plist` to an untracked `Entitlements.appstore.plist` and add:

   ```xml
   <key>com.apple.application-identifier</key><string>TEAMID.org.opengxp.pin</string>
   <key>com.apple.developer.team-identifier</key><string>TEAMID</string>
   ```

2. Build and sign the app. Embed the profile and set an increasing build number (`CFBundleVersion` must rise with every upload):

   ```sh
   npm run build --workspace @pin/web
   npx --yes @tauri-apps/cli@2.13.1 build --bundles app --config apps/desktop/src-tauri/tauri.conf.json \
     --config '{"bundle":{"macOS":{"signingIdentity":"Apple Distribution: OpenGxP (TEAMID)","entitlements":"Entitlements.appstore.plist","bundleVersion":"1","files":{"Resources/PrivacyInfo.xcprivacy":"PrivacyInfo.xcprivacy","embedded.provisionprofile":"/path/to/Pin_AppStore.provisionprofile"}}}}'
   ```

   Do not set the Apple notarization variables for this path: the App Store review replaces notarization. For Intel support add `--target universal-apple-darwin` (needs both Rust targets installed; the Homebrew Rust on the development Mac has only the host target).

3. Verify before packaging:

   ```sh
   codesign --verify --deep --strict --verbose=2 Pin.app
   codesign -d --entitlements - Pin.app        # the four sandbox keys plus the two identifiers
   ls Pin.app/Contents/embedded.provisionprofile Pin.app/Contents/Resources/PrivacyInfo.xcprivacy
   ```

4. Create the signed installer package:

   ```sh
   xcrun productbuild --component Pin.app /Applications \
     --sign "3rd Party Mac Developer Installer: OpenGxP (TEAMID)" Pin.pkg
   ```

5. Upload with **Transporter** (drag in `Pin.pkg`), or from the command line with an App Store Connect API key:

   ```sh
   xcrun altool --upload-package Pin.pkg --type macos --apple-id <APP_APPLE_ID> \
     --bundle-id org.opengxp.pin --bundle-version 1 --bundle-short-version-string 0.1.0 \
     --apiKey <KEY_ID> --apiIssuer <ISSUER_ID>
   ```

   (`altool` uploads are being retired in favour of Transporter; use whichever Apple currently accepts.)

6. **TestFlight for Mac.** After processing, the build appears under TestFlight in App Store Connect. Internal testers (members of the team) need no review. External testers need Beta App Review and a public or invited group. Install via the TestFlight app on macOS. This is the first place the real signature, the profile-based Keychain access group and the sandboxed open panel run together.

## First build with the real identity

Things that cannot be proven headlessly or with ad-hoc signing, to click through once on a TestFlight build:

- Select a folder, quit, relaunch, sign in: the folder reappears without the open panel (bookmark restore), and a revoked or expired grant is not restored.
- Paired-device reconnect after sign-out and sign-in (Keychain under the team signature). If the Keychain refuses items under the real signature, add the app's own access group (`$(AppIdentifierPrefix)org.opengxp.pin`) as `keychain-access-groups`; nothing else should be needed.
- ⌥Space opens the quick prompt, with no permission prompt.
- With a test MDM profile: the server shows as managed and locked; `AllowServerChange=false` locks a user-chosen server.
- The quick prompt has rounded corners and a native shadow, no buttons, closes on blur and Escape.

## Review guideline notes

- Sandbox and entitlements: Guideline 2.4.5. All four entitlements above are used and explained in the review notes.
- No code download, no auto-update, no unrelated launch agents or login items.
- Business and organizations: the app is a client for an organization's own service. Say so in the review notes and give the demo server (3.1.3(c)).
- Synthetic data only in screenshots and the demo server.
