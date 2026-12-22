# Install, connect a provider and update

[User guide](README.md)

## Install Ponderosa Engine

You need a computer you administer, a web browser, and either Codex CLI or Claude Code. Install the provider on the computer running Engine, under the same OS account. If you use Ponderosa from another device, provider setup still happens on the Engine computer. Packaged Engine includes its Node runtime. Your provider can have requirements of its own.

Engine stores Ponderosa's records on the host. Prompts and the input selected for a Run go to your provider. Agents can use the host account's files and shell. Start with a harmless task and sample files.

Download the package for your OS from the release you intend to install. Check its filename and checksum against that release's notes and `SHA256SUMS.txt`. The v0.1.1 targets and filenames are listed below. [Ponderosa v0.1.1 release notes](https://github.com/khaleelclark/Ponderosa/releases/tag/v0.1.1)

| Host | v0.1.1 package | Open after installing |
| --- | --- | --- |
| macOS 14+ on Apple Silicon | `Ponderosa-0.1.1-darwin-arm64.dmg` | Open the disk image, copy **Ponderosa Engine.app** to Applications, then open it there. The beta has an ad-hoc signature. For a verified download, use **System Settings → Privacy & Security → Open Anyway** if macOS blocks it. |
| Ubuntu 24.04 x64 | `Ponderosa-0.1.1-linux-x64.deb` | In a terminal in the download directory, run `sudo apt install ./Ponderosa-0.1.1-linux-x64.deb`. Open **Ponderosa Engine** from the application menu. |
| Windows 11 x64 | `Ponderosa-0.1.1-win32-x64.exe` | Run the installer under your login account, then open **Ponderosa Engine** from Start. The default location is `%LOCALAPPDATA%\Programs\Ponderosa`. Smart App Control can block this unsigned beta. Leave Windows protection enabled. |

v0.1.1 has no AppImage or Intel Mac package. Release qualification applies to the listed artifacts and environments. [Ponderosa v0.1.1 release notes](https://github.com/khaleelclark/Ponderosa/releases/tag/v0.1.1)

Calculate the checksum in the download directory, then compare the full value to the line for the same filename in `SHA256SUMS.txt`. Use `shasum -a 256 Ponderosa-0.1.1-darwin-arm64.dmg` on macOS, `sha256sum Ponderosa-0.1.1-linux-x64.deb` on Linux, or `Get-FileHash -Algorithm SHA256 .\Ponderosa-0.1.1-win32-x64.exe` in Windows PowerShell. Get a fresh copy from the release if the values differ.

When Engine is running, choose **Open Ponderosa**. Use that action again if you close the tab. Engine shows **Version**, **Revision**, **Data**, **Work intake**, and **Live logs**. **Quit Engine** stops the service and can interrupt ongoing work.

**PR #125 source builds.** Engine defaults to a loopback address on its own computer. The web app and operator API have no built-in operator login. Provider sign-in authorizes AI requests through that provider. For access from another device, use a network path restricted to trusted operators or an authenticated proxy and follow the [PR #125 host and origin settings](../../deploy/README.md).

**v0.1.1 packages.** Use **Open Ponderosa** in Engine to establish the launcher-managed browser session. For access from another device, follow the [v0.1.1 network setup](https://github.com/khaleelclark/Ponderosa/blob/2406934dd908ca323651ddecd7683f3b7f7462a8/deploy/README.md#choose-the-network-boundary-explicitly).

## Set up Codex or Claude Code

One provider is enough. You can configure both and choose one for each task when the composer offers that choice. On Windows, use a native Windows CLI with Windows Engine. A CLI installed only inside WSL belongs to a different environment.

- **Codex.** Follow the official CLI installation instructions for your OS. In a new terminal, run `codex --version`, then `codex login` and choose **Sign in with ChatGPT** for subscription access. [Codex CLI setup](https://learn.chatgpt.com/docs/codex/cli) · [Codex authentication](https://learn.chatgpt.com/docs/auth)
- **Claude Code.** Follow the official installation instructions for your OS. In a new terminal, run `claude --version`, then `claude`. Follow its sign-in prompts. Within Claude Code, use `/login` if you need to sign in again. Exit the CLI once setup is complete. [Claude Code quickstart](https://code.claude.com/docs/en/quickstart)

For API billing in the PR #125 build, configure native Codex CLI authentication or have the operator configure `ANTHROPIC_API_KEY` in Engine's host environment for Claude. Engine uses the native authentication it observes. Restart Engine after changing its environment, then recheck sign-in. Keep credentials out of Chat and Agent instructions.

1. Quit and reopen Engine if it was already running during provider installation.
2. In the web app, open **Settings → AI Providers**, or choose **Provider Settings** when prompted from New Chat. Enable the provider you installed.
3. Read the provider status and select **Recheck Sign-In** if offered. A detected sign-in is a local check. **Test Access**, when offered, sends a small live provider request and can consume account usage.
4. From **New Chat**, open the composer model control. Check **Engine**, **Model** and **Reasoning** where shown. The available choices depend on the provider and model. Start with defaults and [send a harmless first task](chats-and-agents.md#send-your-first-task).

If Engine cannot find the CLI, check its status before changing paths. [Provider troubleshooting](troubleshooting.md#provider-not-found-or-sign-in-fails)

## Update Engine

1. Check the target release's notes for platform and data compatibility. Record your current **Version**, **Revision**, and **Data** path. [Ponderosa releases](https://github.com/khaleelclark/Ponderosa/releases)
2. [Back up the whole launcher root and any external working folders](troubleshooting.md#back-up-and-restore). Stop or finish important work and leave Engine quit.
3. Replace the macOS app, install the new Linux package over the existing one, or run the new Windows installer. Use the verified package for your platform.
4. Reopen Engine using the original launcher root. Earlier private builds used `Ponderosa Beta` on macOS and Windows or `ponderosa-beta` on Linux. If **Data** points to a different root, quit and [select the original root](troubleshooting.md#find-your-data).
5. Check the new **Version** and **Revision**, then open a known Chat. Check its messages, settings, an attachment or result, and its working-folder files. Keep the backup until verification passes.

Treat this as a manual update. Compatibility and downgrade support depend on the exact builds and the saved data. PR #125 recognizes the exact `0024` database shape used by v0.1.1. A populated v0.1.1-to-candidate install and rollback still need qualification with the exact packages. If startup refuses your data, preserve both version numbers and follow [refusal and rollback](troubleshooting.md#recover-from-an-upgrade-refusal). [Earlier installation and replacement evidence](../installation-checks.md)

## Remove the application

Finish or stop active work and quit Engine. On macOS, move **Ponderosa Engine.app** to the Trash. For the Linux `.deb`, remove the application with `sudo dpkg --remove ponderosa-beta`. On Windows, select **Ponderosa Engine** under **Settings → Apps → Installed apps** and choose **Uninstall**. Keep the launcher root and external working folders if you intend to reopen the saved work.
