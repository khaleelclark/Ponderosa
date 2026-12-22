# Chats, Agents and Decisions

[User guide](README.md)

## Send your first task

1. On Home or in the sidebar, choose **New Chat**. Ponderosa prepares a managed working folder for an ordinary new Chat.
2. Open the composer model control and select a configured **Engine** and **Model**. Keep the default **Reasoning** setting where offered.
3. Send “Write a three-item checklist for planning a picnic. Reply here. Use only the information in this message.”
4. Read the reply, then ask “Make the checklist suitable for rainy weather.”
5. Close the web tab, reopen through Engine's **Open Ponderosa**, and return to the Chat.

On desktop, **Enter** sends and **Shift+Enter** inserts a newline. On Android and iOS, use **Send** to submit and **Return** for a newline. Use **Chat Actions → Rename** to give the conversation a recognizable name. **Chat Actions → Chat Settings** holds instructions for this Chat and its Agents. Select **Save Changes** after editing the instructions.

## Choose who receives a message

| What you intend | Where to send |
| --- | --- |
| Ask the team a question or give it shared context | Send in the shared Chat. A plain request is shared and activates one responsible Agent. Use the composer destination controls to make any special routing explicit. |
| Give an Agent private instructions | Open that Agent's **Chat**, or explicitly select Agent recipients in the composer. Review the destination before sending. |
| Share information with the whole organization | In the shared Chat, use **Broadcast** in the destination picker. Broadcasts can supply context to the Chat's Agents on later Runs. |
| Ask Agents to divide or review work | Instruct the responsible Agent to assign tracked work and report the result. Agents use **Collaboration** to communicate with one another. |

Check the destination chips, especially when replying after background activity. Direct Messages and Collaboration keep their recorded audiences. Team membership and manager relationships describe responsibility. Agents receive bounded context for each Run, so give a reviewer the facts and file references needed for the review.

Use **Inbox** to revisit activity across Chats. In an Agent's detail view, start with **Chat** for authored messages. Use **Technical details** to inspect execution, including the **Work log** and Run history. A Run may finish with execution output only. Ask for a Chat reply or a saved result as part of the task.

## Read older messages

Scroll up in Chat or Assistant to load earlier messages. As older messages arrive, the view keeps your current reading position. While you read away from the bottom, new messages leave you where you are. Use **Scroll to latest** in Assistant or **Jump to latest message** in Chat to follow new replies again. Reopening the conversation can restore its saved reading position.

## Add an Agent or build a team

1. Open the Chat's **Agents** tab and choose **Add Agents**. You can also open **Chat Actions → Add Agents…**.
2. Select **Create New Agent**. Name the Agent and choose its provider and model. Use **Delegated Under** to choose a manager from the Chat, or **User / Top Level**. Enter an **Initial Message (Optional)** if you want it to start immediately. Otherwise, create the Agent and open its **Chat** when you are ready to send work.
3. Give the responsible Agent a specific task and an acceptance criterion. For example, “Draft a one-page comparison of quiet study and group work in a school library. Ask a managed reviewer to check the claims against my two sources. Wait for that review, address it, and give me the final brief.”

You can ask an Agent to create a visible managed Agent if its tool permissions allow it. Such creation can include a tracked **Request**, the assignment to the worker. A **Join** tracks when requested results arrive so the requester can continue. Inspect the Request outcome before asking for duplicate work. A Request can be cancelled independently of stopping a Run. [Research team example](../learning/index.html#research-team-example)

**Duplicate Existing Agent** and **Import Agent Package** are also available under **Add Agents**. Review the destination and the stated package contents, access choices and activation options before confirming. Full exports can contain private history and files. Templates omit history. An Agent package does not back up the installation. [Package contents and migration limits](../combined-migration-contract.md)

## Use inputs, working files and saved results

- Attach a file using the composer and wait for the upload to finish before sending. Use `@` to refer to files or folders visible in the Chat's working folder. Read the composer limits and any attachment notices. An accepted upload can still be in a format your provider cannot read.
- Open **Files & Results** to find published outputs. Ask the Agent to save a deliverable there if you need a downloadable copy. Review or download the exact file you plan to keep. A managed **artifact** is a captured file with its own stored copy.
- Sidebar folders organize Chats. The **Working Folder** shown in **Chat Settings** is the registered host location. **Agent Settings → Working Folder → Separate Git copy** is available for an eligible Git repository root. It prepares a managed branch and worktree for that Agent. Save or integrate the copy's changes before switching back to **Shared folder**. Working folders and Git copies still run under the provider's host permissions.

For ordinary Chats, **Chat Actions → Archive** keeps history, Agents and files. Open **Manage Chats → Archived Chats → Restore** to bring one back and review any held work. Use deletion only after reading the affected resources and permanence in its confirmation. Workflow-owned Chats use workflow lifecycle controls.

## Queue, steer or stop a Run

- To save a follow-up while an Agent works, open **Send Options** by right-clicking or long-pressing the send or steer control, or pressing **Shift+F10** while it has focus. Choose **Queue After Active Response**. When the composer offers **Queue Message** directly, that action also saves a follow-up. Check the queued message and use its edit, remove or **Steer** controls as needed.
- **Steer** sends new guidance to active work when supported. Earlier effects remain. If steering stays unconfirmed, **Let Current Run Finish** keeps that instruction held. Inspect the Run before sending another instruction.
- **Pause** holds unfinished work where offered. **Resume** prepares a continuation after cleanup. Read any recovery error before trying again.
- **Stop** cancels the selected work, including paused work where offered. Changes to files and external services remain. An uncertain effect needs review before retry.

For a lost submission confirmation, check the shared or Agent Chat for the accepted message and use **Retry** on the original attempt when offered. [Recovery steps](troubleshooting.md#recover-a-task-or-draft)

## Answer a Decision

A **Decision** is a recorded question or approval request linked to the work that asked for it. Open it in the Chat or from **Notifications**. Read its scope, then select an offered choice or use the text answer field. If a choice opens **Something Else**, enter your answer there and submit it. Approval authorizes only the displayed action under its current conditions.

**Skip Question** closes the question without an answer or approval. A blocking Decision holds the work that needs its answer. Other authorized work can continue. If a provider prompt has expired, ask the Agent to issue a new one if the answer is still needed. Use the Decision itself to respond so the answer reaches the work that requested it.
