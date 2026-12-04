# Ponderosa Local Browser development setup

Use this Apple Silicon test build with the enrolled Ponderosa test Engine. Install only one Ponderosa Local Browser helper on this Mac during testing. The development helper keeps its Chrome profile and device key under Ponderosa Local Browser Development and assigns the profile to one Chat.

1. Unzip the bundle. Move **Ponderosa Local Browser.app** to Applications and keep **Unpacked Extension** in a permanent folder. Open the helper. If prompted, enter the HTTPS address of the test Engine, including its port. This registers the address once. macOS may request approval for this internal build.
2. Choose **Open Setup Chrome**. In that dedicated Chrome window, turn on **Developer mode**, choose **Load unpacked**, and select **Unpacked Extension**. Open the extension's **Details** and enable **Allow in Incognito**.
3. From the helper choose **Copy Device Key** and share the public key with the operator of the test Engine for one-time enrollment.
4. In the test Chat choose **Open Locally**. Approve the pairing on the page opened by the helper. Use **Reconnect Local Browser** after a restart that requires fresh authorization. Install the extension once for this profile.

For acceptance, use a disposable Chat and a synthetic PDF. Confirm the same tab returns after Pause and Resume. Check that a personal profile and a second Chat cannot pair. Quit Chrome and verify site storage and cookies are discarded. Check downloads and bookmarks independently. Reopen the Chat and verify pairing works without reinstalling. Switching to the Store build uses its own profile and requires one-time Store setup.

## Native packaging

Set `PONDEROSA_LOCAL_BROWSER_DEVELOPMENT=1` and `PONDEROSA_LOCAL_BROWSER_ORIGIN` to the exact HTTPS test Engine origin. The **Local browser macOS preview** workflow accepts these through its **Development unpacked extension** switch and **Exact HTTPS origin** input. The Engine enrollment uses the existing macOS opt-in and Ed25519 public-key settings described in the Store preview documentation. The default development artifact prompts for the origin once and pins it until the development profile is retired. The launch and reconnect contract is identical for both installers.
