# Ponderosa user guide

Ponderosa gives you a place to work with Codex or Claude Code. **Ponderosa Engine** runs on a computer you administer and opens the web app. You write tasks and review results in the web app. Engine runs the selected provider on its host, using that provider's account and configuration.

1. [Install Engine and set up a provider](installation.md).
2. Choose **New Chat** and send the [first task](chats-and-agents.md#send-your-first-task).
3. Return to the saved Chat to continue, or [add Agents](chats-and-agents.md#add-an-agent-or-build-a-team) when the work benefits from a team.

A **Chat** holds your conversation, its Agents, instructions and working folder. An **Agent** is a continuing worker with its own name, settings and history. A **Run** is one turn of that Agent's work. Closing the web tab leaves Engine and its Runs active.

| What you want to do | Where to start |
| --- | --- |
| Choose an installer, sign in to Codex or Claude Code, or update | [Installation and provider setup](installation.md) |
| Share files, talk privately to an Agent, delegate work or answer a Decision | [Chats, Agents and Decisions](chats-and-agents.md) |
| Build and schedule repeatable workflows or open your Assistant | [Workflows and Assistant](workflows-and-assistant.md) |
| Browse with an Agent or let it work in a supported desktop app | [Browser and Computer Use](browser-and-computer-use.md) |
| Customize settings and notifications or manage saved knowledge | [Settings, notifications and memory](settings-and-memory.md) |
| Recover an interrupted task, find your data, or back up and restore | [Troubleshooting and backups](troubleshooting.md) |

## Which version this guide covers

The feature instructions describe the source at PR #125, commit `4a9ac9334dfef3ea8036f80de1a57918a73167f1`. If you downloaded v0.1.1, use its release notes for the installer contents and platform limits. That release excludes Branches and Local Memory. The integrated Assistant, newer Computer Use options and other later controls in this guide require a build that provides them. Features such as Local Memory, browser grants and native desktop control also need the configuration described on their pages. [Ponderosa v0.1.1 release notes](https://github.com/khaleelclark/Ponderosa/releases/tag/v0.1.1)

The provisional Assistant redesign reference uses the composed PR #127 source at `66578aa06140c33346b5679e6f31473a9676d8e5`. The native Branch lifecycle, including enabled-workflow deletion review, uses Step 3 revision `c5a11f76e237fd6e868c02f4e1ef090482787d45`. See the [verification record](../documentation-verification.md) for candidate and provider qualification.

For a guided tour of messages, delegation and saved work, open the [interactive learning guide](../learning/index.html). Reviewers can use the [procedure inventory](verification.md) to locate the source and reproduce each walkthrough.
