# Browser and Computer Use

[User guide](README.md)

Use the **Browser** panel for a managed website session. **Computer Use** lets an authorized Codex Agent interact with supported apps on the Engine host through screenshots and input. Check the host requirements before choosing a surface.

## Open the Chat Browser and give control to an Agent

1. From the Chat, choose **Open Browser** from the header actions. In an empty panel, decide whether to select **Remember Sign-Ins In This Chat**, then choose **Open Chat Browser**.
2. Enter a URL in **Website Address**. Chrome or Chromium must be installed on the Engine host.
3. To let an Agent browse, choose **Agent → Give Control to** the intended Agent. Check who has control, then send its task. Choose **Take Control** (accessible as **Use Myself** in the standard Chat panel) to interact yourself.
4. On hosts with the native sign-in controls, open **Browser Controls & Sign-In** or **Sign In Privately (Disconnect Agent Access)**. Finish private sign-in and choose **Done signing in** when offered to return. The native hosted display depends on Linux host tools. Check the panel for the available surface.
5. Close the panel to leave the browser running. Use **End Browser Session** in the menu to close the session. A failed session may offer **Reopen Browser**. Save any important form input before ending or replacing it.

With remembered sign-ins enabled and while you have control, **Save Browser Across Chats…** can make the supported browser available to operators across Chats. Review the scope before choosing **Save Browser**. Grant Agent access explicitly and revoke it from the saved browser menu when it is no longer needed. The profile can retain sign-ins independently of which tabs survive a restart. Confirm who has control before entering sensitive information.

A personal Chrome window is a separate connection. **Connect This Chrome** is a configuration-dependent preview and is outside ordinary v0.1.1 setup. Use preview instructions only when your administrator has enabled the compatible extension and server. [Chrome Sharing preview prerequisites](../../apps/browser-extension/README.md)

## Use Computer Use

In **Settings → General → Computer Use**, turn on **Allow Computer Use**. This requires an enabled Codex provider and a supported driver on the Engine host. Tool permissions for the Agent and its Chat still apply. Select **Open Computer Use Viewer** there, or **Computer Use Viewer** in the Browser panel menu. The Viewer shows an Agent's active desktop session after the Agent opens it.

| Engine host | What the PR #125 source can provide |
| --- | --- |
| Linux, offline Editor | Requires a non-root Engine account, Python with Tk, Xvfb and the isolation tools needed by the Linux driver. Bubblewrap must be able to create the private namespaces. The Editor works offline. |
| Linux, Computer Use browser | Requires a separately provisioned broker, systemd 257 or later, Chrome, an approved saved browser, an Agent grant and administrator-approved HTTPS destinations. Ubuntu 24.04's stock systemd is too old for this path. The normal Browser panel remains available with its own prerequisites. [Broker prerequisites](../../apps/server/src/computer-use/linux-browser-provisioning.md) |
| Apple Silicon macOS, app windows | Requires a compatible installed Engine app containing the desktop helper and a signed-in graphical session. Turn on **Allow Mac Desktop Control** and grant **Screen Recording** and **Accessibility** through the permission controls. Check for **Mac Desktop is ready.** before assigning work. |
| macOS, Computer Use browser | Requires a discovered browser executable and the saved browser and current Agent access grant. Release and native qualification apply separately from app-window control. |
| Windows | The PR #125 source has no supported Computer Use desktop driver on Windows. See the separate Chat Browser instructions above. |

For a first Linux Editor exercise, ask the Codex Agent to open the Computer Use Editor and type “Sample text.” In **Computer Use Viewer**, select its session if more than one is open. Click or type to take priority. The Agent will need a fresh observation before more input. **Close Viewer** leaves the desktop active. **Stop Desktop** ends that desktop session. On the Mac app-window surface, **Take Over** ends Agent control of that selected window. Review **Allow Foreground Control** before agreeing if the Agent needs to bring a Mac app forward.

Computer Use options depend on the installed build and host permissions. The published v0.1.1 application sources predate these Computer Use controls. Use the Browser panel described in that release’s guide. [v0.1.1 release notes](https://github.com/khaleelclark/Ponderosa/releases/tag/v0.1.1)
