# Ponderosa Chrome Sharing preview

Chrome Sharing pairs a Chrome profile with a Ponderosa instance. After pairing, turn on **Share all Chrome windows** to give Ponderosa access to eligible HTTPS tabs in every normal window in that profile, including tabs opened later. Pairing starts with sharing off.

## Install and pair

1. Extract the preview ZIP to a folder you can keep. Open `chrome://extensions`, turn on **Developer mode**, then choose **Load unpacked** and select the folder containing `manifest.json`.
2. From the Pine Browser panel, create a Chrome Sharing pairing code for the Ponderosa instance you want to use. The code expires after five minutes.
3. Open the extension and enter the Ponderosa HTTPS address and pairing code. Choose **Pair with Ponderosa**, then approve access to the server address.
4. Check the instance address shown in the extension and turn on **Share all Chrome windows**. Return to Pine Browser to open the shared Chrome tabs.

To update an unpacked preview, extract the new files into the existing extension folder and select **Reload** in `chrome://extensions`. Pair again with a fresh code so Pine can detect target-bound application submission support.

Final grants require Chrome Sharing 0.7.2 or later. The extension activates the verified DOM control directly, so the click is untrusted and has no pointer press or release. Sites requiring trusted input or user activation need manual handoff.

## Control access

- Normal windows in the paired Chrome profile are in scope, with up to 50 eligible tabs. Incognito, other profiles, Chrome settings and other internal pages are excluded. Blank tabs opened by Ponderosa can be used to navigate to an HTTPS site.
- Tabs retain their identity when moved between windows. Refresh the tab list if a tab moves before a command is sent. Selecting a tab in Pine Browser keeps Chrome's current focus. Bring a background tab to the front in Chrome to see its live frame.
- Choose **Take manual control** before signing in or entering sensitive information. Known sign-in pages and detected password or one-time-code inputs pause automation. Choose **Resume sharing** when ready.
- Turn off **Share all Chrome windows** to stop active access and release the connection while keeping the pairing. Use **Forget pairing** to remove the pairing from this Chrome profile. Sharing stays off after a Chrome restart. A server restart or expired pairing may require a fresh code.
- The extension uses a fixed set of Chrome debugger commands. It keeps the pairing token on the device and sends it only to the selected server. Cookies, password stores, and profiles are never exported. Managed PDF, DOCX, and text attachments up to 10 MiB go to a selected file input. Downloads remain manual.
- The Agent cursor marks the coordinates of pointer, click, and text actions. It disappears when the action finishes, the tab switches, or you take control.

## Server setup

Set `PONDEROSA_CHROME_SHARING_EXTENSION_ORIGIN` to the exact extension origin (`chrome-extension://<id>`) to enable **Connect This Chrome**. The HTTPS ingress must authenticate the operator and forward the `X-Ponderosa-Local-Browser-Token` header separately from the server's authorization. Use a consistent extension ID for that server.

## Build and test

Run `pnpm --filter @ponderosa/browser-extension build` from the repository root. Load `apps/browser-extension/dist` as the unpacked extension.

Run `xvfb-run -a node apps/browser-extension/test/chrome-sharing.mjs` on Linux with Playwright Chromium and OpenSSL installed. It creates a temporary browser profile, uses a synthetic HTTPS site and transport, and removes the profile after the test. Its optional `SHARING_PLAYWRIGHT` and `SHARING_CHROME` environment variables select local Playwright and Chromium binaries.
