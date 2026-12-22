# Ponderosa

[Website](https://ponderosa.khaleelclark.com/) · [Public beta guide](https://ponderosa.khaleelclark.com/ponderosa-guide/) · [Source documentation](docs/README.md) · [Download](https://github.com/khaleelclark/Ponderosa/releases/latest)

Ponderosa is a self-hosted workspace for continuing work with AI agents. Use
one agent or organize a team to research a question, coordinate a project,
develop a creative brief, or build and review software. Conversations, agent
roles, assignments and saved results stay available when you return.

You work in a web app. **Ponderosa Engine** runs the service on your computer
and manages startup, status and logs. AI work runs through harness-authenticated
provider tools on that computer; configure credentials in those native tools or
the host environment, never in Ponderosa.
Saved history helps work continue, but does not mean an agent recalls every detail.

## Public beta

[`v0.1.1`](https://github.com/khaleelclark/Ponderosa/releases/tag/v0.1.1) is the current public beta. Downloads and release notes are available in the [public releases](https://github.com/khaleelclark/Ponderosa/releases) for [khaleelclark/Ponderosa](https://github.com/khaleelclark/Ponderosa).

Linux, macOS and Windows are the beta targets.

Codex and Claude Code are both supported, using your existing provider
subscription or API billing mode. Choose either provider, or configure both. Available models,
reasoning settings and tools depend on the provider and account.

## Prerequisites

- A computer you administer and a modern web browser.
- Codex CLI or Claude Code installed and configured for subscription or API billing under
  the same OS account that runs Engine. See [provider setup](https://ponderosa.khaleelclark.com/ponderosa-guide/#first-run).
- For internal browsing, Chrome or Chromium installed on the Engine host.
  [Browser setup](https://ponderosa.khaleelclark.com/ponderosa-guide/#browsers) explains the platform limits.

The application packages include their own Node runtime. Node and pnpm are
needed only to develop or build Ponderosa from source. Agents use the host
account’s files and shell; a working folder is not a security sandbox. Self-hosting
stores Ponderosa’s records locally, while AI requests still go to your provider.

## Install and open

Download the packages and follow the installation instructions in the
[v0.1.1 release](https://github.com/khaleelclark/Ponderosa/releases/tag/v0.1.1):

| Beta target | Package format |
| --- | --- |
| Ubuntu 24.04 x64 | `.deb` |
| macOS 14+ on Apple Silicon | `.dmg` |
| Windows 11 x64 | Installer `.exe` |

This release does not include AppImage or Intel Mac packages.

**macOS:** The app has an ad-hoc signature and is not notarized by Apple. If
blocked, use **System Settings → Privacy & Security → Open Anyway** to approve
this app.

**Windows:** Smart App Control may block this unsigned beta from starting.

The release includes an offline user guide and `SHA256SUMS.txt`. Consult the
release notes and [qualification record](https://github.com/khaleelclark/Ponderosa/releases/download/v0.1.1/Ponderosa-0.1.1-qualification.json) for the
exact packages and tested environments. Platform targets do not establish
minimum-OS qualification or support for other platforms.

Use the release package and instructions for your platform.
Open **Ponderosa Engine**, then **Open Ponderosa** to enter the web app. Closing a
web tab leaves the service running. **Quit Engine** stops it and can interrupt work.
See the [user guide](https://ponderosa.khaleelclark.com/ponderosa-guide/) for sign-in, recovery, local data and updates.

## Try a first task

A **Chat** holds a conversation, agents, instructions and a working folder.
An **Agent** is a continuing worker identity. A **Run** is one turn of that agent’s work.
You can start with an ordinary Chat before creating a team.

1. Choose **New Chat**, then select Codex or Claude Code and an available model
   in the composer. Choose **Reasoning** where offered, or keep the default.
2. Send: “Write a three-item checklist for planning a picnic. Reply in this
   Chat. Do not browse or change files.”
3. Read the reply, then ask: “Make the checklist suitable for rainy weather.”
4. Reopen the web app through Engine and return to the saved Chat.

For a larger noncoding task, ask how a school library could support both quiet
study and group work. Supply reports or links, compare evidence and trade-offs,
and ask for a brief with sources. An ordinary folder is enough; Git and file
uploads are optional. The [research-team walkthrough](https://ponderosa.khaleelclark.com/ponderosa-guide/#research-team-example)
shows how agents can divide, review and combine that work without a coding phase.

## Learn more

- [Installation and user guide](https://ponderosa.khaleelclark.com/ponderosa-guide/#first-run): setup, everyday use,
  troubleshooting, data and updates.
- [Interactive user guide](https://ponderosa.khaleelclark.com/ponderosa-guide/): how Chats, agents, assignments,
  decisions, files and the internal browser work, with search and navigation.
- [Source development](https://ponderosa.khaleelclark.com/ponderosa-guide/#setup): Node 24, pnpm 11.10.0 and
  a separate development data directory. Source builds are separate from installation.
- [Packaging and platform qualification](docs/current-qualification.md): current
  build entry points, qualification evidence and remaining platform gaps.
- [Linux service deployment](deploy/README.md): advanced host and network setup.

## Help and feedback

Use this repository’s bug-report template for public bug reports.
[Bug-report guidance](.github/ISSUE_TEMPLATE/bug_report.md) lists the useful details.
Remove credentials, personal information and private task content from logs and
screenshots. Report suspected vulnerabilities privately as described in
[SECURITY.md](SECURITY.md).

For startup or access problems, begin with Engine’s status, **Work intake**,
**Data**, and **Server**/**Errors** logs. If the web app opens, check **Provider
Settings** and use **Recheck sign-in** where offered. See the
[recovery guide](https://ponderosa.khaleelclark.com/ponderosa-guide/#recovery) before changing files or paths.

Beta feedback and documentation corrections are welcome. External implementation
and test-code contributions are not being accepted during this beta. No response
or fix deadline is promised.

## Credits

Ponderosa was created by [Khaleel Clark](https://github.com/khaleelclark).

### Native harness billing mode

Codex and Claude Code can use a subscription or configured API credentials through
those same CLIs. Ponderosa does not collect, store, export, or log credential
values. Configure login using the native Codex CLI; for Claude API billing set
`ANTHROPIC_API_KEY` in the daemon's host environment. Host environment changes
require a normal daemon restart; Ponderosa never edits the environment or logs
in on your behalf. No direct provider HTTP integration is used.

Ponderosa automatically uses the authentication already configured in the native
harness. There is no separate billing-mode selection in Provider Settings.
Recheck sign-in after changing native login. Agent identity, canonical history,
model, permissions and settings are retained. At the next turn, an observed mode
change retires incompatible provider caches through the existing session-contract
boundary; uncertainty, reconstruction and cleanup guards still apply.
Removing the former selector alone preserves an existing session when its complete
contract and observed native authentication still match. Saved selector preferences
are ignored. Older clients that submit `providerBillingModes` receive HTTP 400 and
must reload/update; unrelated preferences are retained. No credentials are migrated.

Status distinguishes CLI login / environment presence from a successful provider
request. Claude key presence is explicitly unverified. Recheck/model tests can
incur the selected account's normal charges and run only on explicit request.
No real-account/API parity qualification is implied by controlled fixture tests.

Retained native commands and managed recovery require the accepted contract's
nonsecret observed authentication mode to match a current, unexpired native-auth
observation. Missing, unknown, stale or mismatched evidence holds the operation
before reopening or mutation; recheck native sign-in to renew an expired
observation. Old accepted packets are never rewritten, and their former selector
or a bare hash is not evidence of observed authentication. Historical packets
without this evidence cannot authorize retained commands or recovery; this does
not replace their session, replay work or authorize Context Refresh. Ordinary
turn compatibility and pause recovery keep their existing separate rules.
Fresh read-only commands without a retained session keep their existing path.
This observation is not an atomic lock against external credential changes.
