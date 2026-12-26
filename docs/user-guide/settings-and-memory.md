# Settings, notifications and memory

[User guide](README.md)

## Find the right settings

| Where | What you can change or inspect |
| --- | --- |
| **Settings → Operator Profile** | Your display name, handle and picture. Agents use this identity when addressing you. |
| **Settings → General** | Appearance, text size, Agent defaults, voice and audio, Computer Use, optional memory, tool permissions, provider session rollover and data lifecycle. |
| **Settings → AI Providers** | Provider availability, sign-in checks, default model and Reasoning. Use **Provider Activity** for recorded Run telemetry and **Provider usage** for available account information. Provider-reported token totals do not measure cost or remaining quota. |
| **Chat Actions → Chat Settings** | Chat instructions, notification mode, attachment storage and the working-folder location. With Local Memory configured, this dialog also offers the Chat's global-search grant. |
| **Agent Settings** | The Agent's instructions, runtime settings, notifications, working folder and available capability choices. |
| **Workflows → Settings** for a selected workflow | Saved workflow variables, dependencies, execution policy and lifecycle actions. |
| **Assistant → Settings** | Name, instructions, provider/model and automatic checks. |

Use the save button beside the relevant group when shown. Some settings, including notification modes, save immediately. If a save fails, read the inline error and preserve the unsaved text before reloading.

## Choose what gets your attention

**Inbox** shows communication across Chats. **Notifications** shows alerts and links back to the associated work. A bold Chat title can also indicate ordinary unread messages even when no alert was created.

1. Open **Settings → Notifications**. Turn on **Direct Agent Responses** or **Project Broadcasts** if you want those communication alerts. Both start off on a new installation. Decisions and failures can generate their own actionable notifications.
2. For a Chat or Agent, open its settings and choose **All**, **Needs Attention Only**, or **Muted**. An Agent can choose **Use Chat Setting** to inherit its Chat's mode. Ordinary unread activity can still appear while alerts are muted.
3. To receive browser push on this device, select **Enable Browser Push** when eligible and approve the browser prompt. Deployment and browser permission determine availability. In-app notifications remain available if push is unavailable or blocked.
4. Read the source Chat or Agent message to clear its unread state. Opening an alert and answering its Decision are separate actions.

## Use Local Memory when configured

An Agent can use the current Chat, its saved instructions, and authorized history without Local Memory. Local Memory adds explicit storage and search of saved facts. It is optional and requires the operator to provision a compatible Chroma backend, pinned local models and an operator-owned configuration and policy directory. Engine reads this configuration from the absolute file path in `PONDEROSA_LOCAL_MEMORY_CONFIG` at startup. Ask the operator to check the startup and storage binding if the controls or tools are missing. [Current configuration fields](../../apps/server/src/local-memory-config.ts) · [Current provisioning limits](../memory-scope-provisioning.md)

- **Chat memory** can contain private facts for one Agent or team facts shared with the Chat's Agents, subject to current permissions. Ask the Agent to save or find a specific fact and tell you its source. Use a harmless fact to check what it can actually retrieve in a later Run.
- **Installation-global memory** stores knowledge available across eligible Chats. Open **Chat Settings → Search global memory in this Chat** to grant or revoke global search for that Chat. New ordinary Chats default to global search when Local Memory is configured. Check the actual switch for an existing Chat. Writing a global fact and reading global memory are separately controlled. Without the read grant, an authorized Agent can still search Chat memory.
- To move selected global facts, open **Settings → General → Memory → Transfer Selected Global Memory**. Select and review the records before downloading. On the destination installation, choose the file, select records, and review the import. The transfer can include versions and conflicts. Existing records remain available for explicit reconciliation.
- The **Memory** settings and eligible Chat settings also show forgotten-memory controls. Read the exact scope before acting. If a write or cleanup has an unknown outcome, review the saved hold and lifecycle status before retrying.

Saved facts can be stale. Ask the Agent to distinguish the source and scope of a remembered fact from what you have instructed it to do now. Agent and workflow package transfers have separate memory rules. [Package contents and migration limits](../combined-migration-contract.md)

### Use a preference in Assistant

In a disposable Chat with Local Memory available, ask Assistant to remember a harmless preference, such as “For my sample travel plans, prefer refundable tickets.” In a later turn, ask for two sample options and check whether it used the preference. If you change the standing preference, name the old and new values. For a one-time exception, say it applies only to the current task.

If a correction affects work already in progress, name the assignment as well. Check the saved preference, the assignment's correction and the worker's updated result separately. To retire the preference from ordinary recall, ask Assistant to forget it and check that the operation succeeded. The **Memory** settings provide separate operator controls for permanent deletion.

After a verified private Chat memory update or forget, Assistant can refresh its provider session before the next eligible saved message. This also works after verified session rollovers. Your Assistant and Chat stay the same. Fresh context excludes the retired entry and affected earlier material while authorized past conversations remain available in Chat and through History. A retrieved earlier preference can explain what was said then. For current work, Assistant uses current instructions and active saved memory. Use the separate deletion controls to remove a conversation or file. If the message is held before it reaches the provider, inspect that saved message and its hold reason. Use the recovery or retry action offered for the original input. Check the memory receipt and any worker correction separately. Each can succeed while the next message is still held.
