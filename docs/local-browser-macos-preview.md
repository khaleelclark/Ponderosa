# Ponderosa Local Browser for macOS preview

The first preview is Apple Silicon and one Chat per installed profile. The Store supplies the extension and its stable ID. The desktop app supplies an isolated Chrome user-data directory, Native Messaging registration and the registered Open Locally link. The helper pins the exact Engine origin at build time and the first authorized Chat on the device. Its profile cannot pair a second Chat. The Engine opt-in is separate from hosted browsing.

## Package and enroll the preview

1. Build the extension with `pnpm --filter @ponderosa/browser-extension build`. Use the Chrome Web Store package containing the WebExtension files at the archive root. Create a private Store item and add the acceptance tester. Include permission and data-use disclosures.
2. Build the DMG in the **Local browser macOS preview** native workflow using the Store item ID and exact test Engine HTTPS origin. For a notarized DMG, build on an authorized Apple Silicon host with `PONDEROSA_MACOS_SIGN_IDENTITY` and `PONDEROSA_MACOS_NOTARY_PROFILE` set, after preparing the pinned Node runtime. CI's default ad-hoc DMG is for internal testing. macOS may require explicit approval to open it.
3. Install **Ponderosa Local Browser** in Applications. Open it and choose **Open Extension Store**, then authorize the extension in that Chrome window. Open Manage Extension and enable **Allow in Incognito** once. From the helper choose **Copy Device Key** and give the public key to the Engine operator. The key is for device enrollment only. Pairing never asks for that key or a code.
4. On a disposable test Engine set `PONDEROSA_LOCAL_BROWSER_MACOS=1`, `PONDEROSA_LOCAL_BROWSER_PUBLIC_KEY` to the enrolled public key and `PONDEROSA_LOCAL_BROWSER_ORIGIN` to the exact HTTPS origin embedded in the helper. The server, UI and extension must be on the matching revision.

## What to verify on the Mac

- Open the Chat browser menu, choose **Open Locally**, and approve in its private Chrome window. The Chat should automatically attach the connection for that launch. Profile ownership, the selected Chrome process and private context are required. A personal Chrome profile and a second Chat must fail.
- Pause in the extension, interact on the controlled HTTPS page, then resume the same tab and grant the Agent fresh control. Exercise agent inspection and one managed synthetic PDF upload through Pine HTTPS and compare its digest.
- Restart the Engine and use **Open Locally** again to attach the retained tab, with a fresh grant. Quit Chrome completely, reopen from the same action, and verify pairing works without setup while the old private form and site state are gone. Confirm protected work from a second Chat still cannot use this profile.
- Check that full private shutdown discards cookies and site storage. Check independently for downloads, bookmarks and extension state that might outlive the private session. Review those findings before adding any second-Chat support.

## Contract for Job Radar

Use the Chat's existing local pairing endpoint. The desktop mode reports `desktop: "macos"`. The authorized launch response includes a short-lived `launchUrl` and `launchId`. Open the link only from an operator action, keep it out of logging and telemetry, and wait for a connection with the exact `launchId` before attaching. Install the helper and Store extension once per device. Use fresh consent for each new authorization. Keep hosted as the default.

Reuse Job Radar's existing reviewed packet, explicit approval, durable attempt and acceptance evidence. Local connection, inspection and upload do not authorize submission. The exact document/field/artifact check, durable one-shot dispatch and acceptance observation still need to be exercised through the local transport before enabling automatic local submission or Tracker recording. Reconnecting cannot authorize repeating a possibly dispatched action. No separate gateway is required.
