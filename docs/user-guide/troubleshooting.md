# Troubleshoot and protect your data

[User guide](README.md)

## Check Engine and the web app

Open Engine and read its status, **Work intake**, **Version**, **Revision** and **Data**. In **Live logs**, choose **Server** or **Errors**, then **Refresh**. Preserve unsent input before reloading, restarting or quitting. **Open Ponderosa** opens the service address Engine is using now.

| Problem | First action |
| --- | --- |
| Engine cannot start or says the data is unsupported | Keep the launcher root intact and capture the exact startup error and revisions. If this follows an update, compare the package's compatibility instructions and keep the pre-update backup separate. |
| The web app will not open | Wait for Engine to show a reachable state, then choose **Open Ponderosa**. Check **Live logs** if it remains unavailable. |
| **Updates delayed** | Open the notice and use **Retry** if offered. Check the Agent and Run after reconnection. The notice describes the connection to the interface. |
| **This view could not be loaded** | Save unsent input and choose **Try Again**, then **Reload Ponderosa** if offered. |
| Browser or desktop failed | Read the session error and check the host, profile and grant requirements. Reopening can lose tabs and unsaved forms. [Browser and Computer Use](browser-and-computer-use.md) |
| Windows needs a reboot after Engine could not verify an earlier process stopped | Save other work, restart Windows, then open Engine again. |

## Provider not found or sign-in fails

In **Settings → AI Providers**, check whether the CLI is installed, enabled and recognized. Confirm its version and sign-in under the Engine host account, then use **Recheck Sign-In** if offered. **Test Access** can use provider account allowance. Keep the exact rejection and check the account or usage information before trying again.

If Engine still cannot discover an installed executable, find its absolute path in the host terminal. On macOS or Linux, use `command -v codex` or `command -v claude`. On Windows, use `(Get-Command codex -ErrorAction Stop).Source` or replace `codex` with `claude` in PowerShell. An administrator can set `PONDEROSA_CODEX_BIN` or `PONDEROSA_CLAUDE_BIN` in Engine's launch environment, or set the relevant `providers.codex.executable` or `providers.claude.executable` field in the launcher root's `config/launcher.json`. Quit Engine before editing the file, preserve other fields, then restart and recheck the provider. These fields take executable paths. [Launcher path examples](../user-guide.md#provider-executable-paths)

## Recover a task or draft

- **New Chat creation is unconfirmed.** Use **Retry** or **Recover Earlier Chat** when offered. Keep the original draft and browser storage while you recover it.
- **A send is unconfirmed or the draft reappears.** Check whether the exact message reached the Chat. Use the original submission's **Retry**, **Restore** or **Discard** as appropriate. Review its attachments before sending.
- **The Agent seems stuck.** Check its queue, Work log, Run status and open Decisions. A long command can be quiet. If you intend to interrupt work, use the Run's own **Stop** or **Pause** controls.
- **An action may have happened before interruption.** Inspect the original Run and any resulting file, receipt or external service before retrying. A restart preserves saved records but does not reverse earlier effects or prove an interrupted action's outcome.
- **A Decision expired.** Ask the Agent to issue a fresh question if the work still needs the answer.
- **A workflow publication or launch is unconfirmed.** Check the published version or execution list, then use the original attempt's recovery control when shown.

## Find your data

Engine's **Data** field normally points to the `data` child of the launcher root. Use the actual path shown on your Engine and check the location of external working folders from Chat settings.

| Host | Default launcher root |
| --- | --- |
| Linux | `$XDG_DATA_HOME/ponderosa` or `~/.local/share/ponderosa` |
| macOS | `~/Library/Application Support/Ponderosa` |
| Windows | `%LOCALAPPDATA%\Ponderosa` |

To reopen a custom or older private root, quit Engine and set `PONDEROSA_LAUNCHER_DATA_DIR` to the original launcher root in the environment that starts Engine, or use the bundled launcher with `open --data-dir` followed by that directory. Select the parent of the `data` directory. This opens the existing data in place. [Bundled launcher paths by platform](../user-guide.md#launcher-commands)

## Back up and restore

1. Record the current build, launcher root and external working-folder paths. If Local Memory is configured, also coordinate backups of its independently configured backend and policy state with the operator.
2. Finish or intentionally stop active Runs. Choose **Quit Engine** and confirm shutdown before copying.
3. Copy the entire launcher root to a separate backup location. Copy external working folders separately and record their original paths. Date the copies and keep them private. The launcher root can contain signed-in browser profiles and private Chat data.
4. To restore, keep Engine stopped, preserve the current folders as separate copies, and restore complete backed-up folders to their original locations. Use the build that is known to open the backed-up data.
5. Open Engine with that launcher root. Check a previously saved Chat, settings, an attachment and downloadable result, and its working-folder files before removing any previous copy.

A complete folder copy includes launcher configuration. Provider credentials live in the provider's own storage. Agent packages serve a different purpose. The folder-copy procedure has historical evidence from disposable macOS, Linux and Windows fixtures. The separately packaged offline tool's combined external-folder restore failed on the Windows packages exercised there. [Exact installation and restore checks](../installation-checks.md)

## Recover from an upgrade refusal

1. Quit Engine. Record both versions, the **Data** path and the exact refusal. Keep the refused root and the pre-upgrade backup separate.
2. To return to the earlier version, reinstall the build known to open the backup. With Engine quit, restore the complete pre-upgrade backup using [Back up and restore](#back-up-and-restore). Use a fresh copy of that backup for any later upgrade rehearsal.
3. Reopen the earlier build and verify a known Chat, its attachments and working files. Preserve the refused root until its recovery is settled.

## Report a problem

Include the Engine version and revision, OS, installation method, provider and CLI version, what you did, what you expected, and the exact failure. For browser problems also include the host browser and surface in use. Use **Copy** in Engine's logs for a short relevant excerpt and remove secrets, private content and personal paths before sharing. [Bug-report template](../../.github/ISSUE_TEMPLATE/bug_report.md) · [Private security reporting](../../SECURITY.md)
