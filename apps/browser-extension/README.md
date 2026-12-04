# Ponderosa Local Browser (0.6.0)

Pair a window in an isolated desktop Linux Chrome profile to one Ponderosa Chat.
The launcher uses a fresh user-data directory for each session. Its native
messaging helper verifies the Chrome process and that directory before approving
a pairing. The existing extension carries browser commands over HTTPS.

## macOS Store preview

The Apple Silicon installer uses the same extension with a private Chrome Web
Store listing. See [macOS preview qualification](../../docs/local-browser-macos-preview.md)
for packaging and physical-device checks.

## Linux prototype setup

1. Build with `pnpm --filter @ponderosa/browser-extension build` and keep the
   `dist` directory at a permanent path. Use current stable Google Chrome.
2. Find the extension ID shown when that directory is loaded unpacked in a
   temporary Chrome profile. Run `node dist/local-browser-host.mjs setup <extension-id>`
   from the browser-extension package. This prepares the helper for launched profiles and creates
   the desktop signing key. The helper uses the local Node executable on PATH.
3. Set `PONDEROSA_LOCAL_BROWSER_PUBLIC_KEY` on the Engine to the output of
   `node dist/local-browser-host.mjs public-key`. Set
   `PONDEROSA_LOCAL_BROWSER_ORIGIN` to the exact public HTTPS origin. The private
   key remains on the desktop. With both settings unset, new pairing is disabled.

## Pair a Chat

1. Run `node dist/local-browser-host.mjs launch` in your desktop session, then load
   the extension from the same unpacked directory in that Chrome profile.
2. In Ponderosa, open the Chat's Browser menu and choose **Pair Isolated Local
   Chrome** to create a five-minute code.
3. Open the extension in the isolated window. Enter the server origin and code,
   approve the window grant, then select **Connect this window**. On the Chat
   side, select the connected window and then use the existing Agent grant.
4. To verify or sign in, choose **Pause for manual control** in the extension.
   Complete the interaction directly on the site, then choose **Resume browser
   access** and grant Agent control in the Chat when appropriate.

One launch supports one pairing. If the claim or transport fails, start a fresh
isolated Chrome. Closing Chrome ends the pairing and removes that local profile.
The helper trusts the local OS account and does not attest a remote device or
read site credentials. Keep its signing key private.

## Boundaries

- One connected window, up to 50 HTTPS application tabs. Blank tabs created by
  Ponderosa are supported; Chrome/Edge settings/new-tab pages are not automated.
- The extension uses the tabs permission to enumerate the selected window and
  debugger permission to interact with its tabs. No arbitrary remote JavaScript
  or CDP commands are accepted. Credentials, cookies and profiles are not copied.
- New tabs inside the connected window are included. Popup windows are **not**
  automatically included. Moving a tab out removes access. Closing the window
  ends the connection. Watching another tab does not change the Agent's work target.
- **Pause for manual control** detaches all controlled tabs but keeps the pairing.
  Known sign-in URLs or encountered password/OTP forms automatically pause access.
  Finish signing in directly in Chrome/Edge, then explicitly choose **Resume browser
  access** in the extension. No new code is needed. Paused commands and screenshots
  are blocked, and interrupted commands are never replayed. **Disconnect window**
  ends the pairing without closing tabs. Network failures and browser/server
  restarts still require a new pairing; these are distinct from an authentication pause.
- Agents can attach authorized chat artifacts (PDF, DOCX, or text, up to 10 MiB)
  to a selected file input. Bytes are transferred in memory; no access to arbitrary
  local paths is granted. With multiple file inputs, supply an explicit selector.
  Embedded cross-origin frame upload controls are not supported yet. Attachment
  verification confirms the file input, not a successful final site submission.
  Downloads remain manual. Resizing Ponderosa does not resize Chrome.
- A short-lived, non-interactive Agent cursor marks click, fill, typing, and
  scroll actions in the connected tab. It is hidden from Agent inspection and
  screenshots and cleared when browser control pauses or disconnects. Agent
  tools issue discrete actions, so the cursor marks action targets rather than
  pretending to track continuous mouse motion.
- Google/iCIMS compatibility is not guaranteed. This does not bypass CAPTCHA or
  authentication restrictions. Manual Chrome/Edge consent and real sign-in testing
  remain user qualification.

The maintained checks are in `tests/browser/local-browser-transport.test.mjs`.
Production site acceptance and guarded final submission are separate from pairing.
