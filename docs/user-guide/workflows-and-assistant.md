# Workflows and Assistant

[User guide](README.md)

## Try a workflow in Branches

A workflow is a saved series of steps and a rule for when it starts. In a build with Branches, choose **Open Ponderosa Branches** in Engine or open `/branches` at the Engine's web address. The **Workflows** workspace is separate from ordinary Chats.

If existing workflows hide **Try an example**, use a fresh disposable Branches workspace. This walkthrough works without a configured provider.

1. On an empty Workflows home, choose **Try an example**. It opens the published **Approve a sample request** workflow. The example needs neither a provider account nor a working folder.
2. Choose **Run once** in the workflow header or **Workflow Actions**. Leave **Run Input** empty and confirm **Run once**.
3. Under **Selected Run**, choose **Approve**. Check for **Sample request approved** and a completed execution.
4. Open **Executions** (shown as **Runs** in compact navigation) to revisit the Run and inspect the completed step.

To build your own, choose **New Workflow**, enter a **Workflow Name**, and choose **Create**. In **Workflow**, use the canvas or outline to add a step after the trigger. **Approval** is a useful first step. **Agent Task** needs a configured provider and an Agent setup appropriate to the workflow. The **Step Settings** inspector shows missing fields. Choose **Review changes**, review the effects and choose **Publish workflow**. A published version is what scheduled Runs use. If you have unpublished edits, read the Run dialog to confirm which version will run.

### Keep the same Agents between workflow runs

A workflow can use persistent Agents in Chats owned by that workflow. This is useful when the same people in a simulation, or the same specialists in an ongoing project, should keep their identities between runs. Agents from an ordinary Chat or a Chat created for a single execution are ineligible for that binding.

In the Assistant redesign build, ask Assistant to reuse or create the residents under the named workflow and verify the current version and bindings. If you want it to stage changes to an existing workflow, the workflow and its trigger must already be disabled. Review and disable them separately if that is what you intend. Assistant can run a one-off test when it owns the inactive workflow, the draft changes have been published and there are no pending draft edits. The test uses the exact published version and binding and requires an active task owned by that Assistant.

When reviewing a change, check that the chosen Agents belong to the intended workflow's persistent Chat. Test with disposable data while automatic intake is off. For example, use the first test to have five residents write a shared board entry. Use the second test of the same published version and binding to read that entry. In **Executions**, confirm that both results use the same five resident Agents and that the second contains the first test's entry. A saved draft and a successful first run each leave continuity unverified.

### Review a workflow change requested through Assistant

In the Assistant redesign build, name the workflow and ask Assistant to show the changes before applying them. For activation or permanent workflow deletion, open the native Decision and review the exact version, binding and impact. Choose **Approve** or **Decline**. After approval, check Assistant's action receipt and the current workflow state. If the reviewed workflow changed, expect a fresh Decision. The deletion review lists the owned Chats and Agents and summarizes the active or pending work that cleanup affects. An enabled workflow can be reviewed if its affected state is available and within review limits. The approved cleanup stops owned active work before removing Ponderosa records. If a called execution in another workflow remains active, wait for it to settle before requesting a fresh deletion review. User working folders remain.

To try activation directly in Branches, follow the steps below.

### Enable a workflow prepared by Assistant

1. Open the link Assistant provided for the exact published workflow. It starts disabled. Review any **Test once** result in **Executions** before opening activation.
2. Choose **Enable** and read **Review workflow activation**. Compare the version and binding, allowed actions, grants, restrictions, expected results, and when the trigger would run. If the version or access changed, review the current information again.
3. Choose **Enable** in the review only if those settings match what you intend. This makes the workflow available and admits automatic intake if the reviewed trigger enables it. For manual-only workflows, use **Run once** when ready.

## Schedule automatic runs

Test the workflow manually with harmless input first. To schedule the published approval sample, use a disposable workspace so the test can create a Decision without disturbing other work.

1. Open the workflow's trigger to show **Trigger settings**. Under **How it starts**, select **On a schedule**.
2. Choose **Repeat at an interval** and set **Every** and **Unit**, or use **Cron** with a five-field **Cron Expression** and **IANA Timezone**. For a short local exercise set **Every** to 1 and **Unit** to **Minutes**.
3. Under **When already running**, choose whether to **Queue every run**, **Run latest after current**, or **Update current run**. The last option can steer a supported Agent step and otherwise keeps the latest event for a following Run.
4. Turn on **Allow automatic runs in this draft**, then select **Review changes → Publish workflow**. In the published trigger, check **Automatic runs on** and **Next run**.
5. Confirm an **Automatic Run** appears under **Executions** and review its result. Choose **Pause schedule** after the exercise and verify **Automatic runs paused**. Use **Resume schedule** to enable the published schedule again. Check any Runs already admitted separately.

Engine must be running and accepting work when a Run starts. A repeating schedule can catch up after downtime under its configured policy, so check published intake and the execution list before resuming. **Workflow availability** affects the whole workflow. Use the schedule's own controls if you only intend to pause automatic intake.

The same trigger editor offers **When a webhook arrives** and **When files change**. A webhook uses the published URL and a stable event ID for the same delivery. Treat network exposure as a separate deployment choice. A filesystem trigger watches its configured working directory and filters. It supplies paths and event types. [Scheduling behavior](../reliability-scheduling.md) · [Workflow webhook intake](../user-guide.md#branch-webhook-intake)

## Open Assistant

In the Ponderosa workspace, choose **Assistant** in the compact left navigation beside **Inbox**, or open `/assistant` at the Engine web address. Follow any provider or setup notice. If a setup attempt failed, use **Retry Assistant Setup** when shown. Returning to an ordinary Chat preserves its view and draft. An individual workflow's designated Output Agent can also have a standalone `/apps/<agentId>` view.

In the Assistant redesign build, use ordinary **Send** for both questions and assignments. For an assignment, include the desired outcome, constraints and how you will judge the result. For example, “Compare the two sample notes in the named test Chat and give me three differences with filenames. Use only that Chat.” The sent indicator confirms delivery to Ponderosa. Open **Assistant tasks** to check whether the assignment is saved, waiting for capacity, in progress, in independent review, or waiting on a Decision. You can send a separate short question while workers continue. When Assistant can start its next turn, it normally takes queued conversation ahead of routine task updates. An active Assistant response, scheduler capacity or a context hold can still delay a reply.

Expand a task to see its revision, watches and **Work trace**. Use **Link to task** to return to an assignment you can access, even after it leaves the recent list. To correct an active assignment in the redesigned Assistant, use ordinary **Send** and name the task and change. A clear correction can apply from that message. If Assistant offers numbered choices, reply with the offered label or a choice such as “the second one.” If the choice is invalid or ambiguous, or the task changed, Assistant can offer current choices while keeping your original instruction. If an older question has no numbered choices, reply with the task’s full title. You can also use **Add correction** on the exact task card. **Result ready for follow-up** means evidence has arrived and Assistant still needs to follow through. For watched work, **Complete** follows verification and delivery of the result.

**Cancel task** ends Assistant follow-up for that assignment. Inspect any already delegated Requests, active Agent Runs and workflow executions at their own destinations. Use the relevant Cancel or Stop control if you also intend to end that work.

Assistant can read permitted project status, create a Chat or start tracked work across Projects when current tool permissions allow it. Name the intended Chat and check the result or receipt before repeating the request. Access to additional host files, named SSH targets and external watches depends on operator configuration. Gmail arrival watches additionally require operator-provisioned Gmail and Pub/Sub credentials, a topic, and a pull subscription. [Assistant host grants](../assistant-workspace.md#tasks-and-host-grants) · [Gmail arrival watch prerequisites](../assistant-workspace.md#gmail-arrival-watches)

If the handset is available, open a call and use **Start Call** when prompted. The provider, device audio and browser permissions determine availability. Use **Mute Microphone**, **Transcript** for typed input or review, and **End Call** when you are done. Check the call receipt if a turn was interrupted or unconfirmed before sending the same instruction again. [Call drafts and retries](../ui-detail-reference.md#call-drafts-and-retry)

On supported ordinary turns, Assistant can show reply text as it arrives and replace the preview with the saved reply. Use the task’s **Work trace** for delegated work and its evidence. Calls have their own controls and availability.

### Manage authorized work from Assistant

On the Josh redesign, name the exact Chat, Agent or task in an ordinary message. For example, ask Assistant to inspect a specific Agent's current Run, rename a Chat or navigation folder, find a permitted artifact link, or read `notes/status.md` from an Agent's workspace. Use the returned links and verify the observed state. Current workspace permissions govern both sides of the action. A Branch-owned Chat stays under its workflow. For permanent deletion, review the native Decision and its affected resources.

If Assistant has the native management tool and can see the pending ordinary Decision, use its ID and send `Answer Decision <id>: <text>` or `Choose <optionId> for Decision <id>`. Respond using the native control for scoped approvals, structured questions or provider forms. To stop Assistant follow-up for one task, use **Cancel task** on its card or send `Cancel Task <id>` on a build with the native management tool. The matching `Pause Task <id>` and `Resume Task <id>` commands address the same task. Check the Work trace for any delegated work that still needs its own control. [Native management scope](../technical-reference/capabilities.md#assistant-workspace-management)

## Change automatic Assistant checks

Open **Settings** from Assistant. Set **Assistant Instructions**, **Provider** and **Model** with their respective save buttons. Under **Automatic Checks**, select **Run Automatically**, set **Check Every (Minutes)** when available, and choose **Save Schedule**. Fresh default checks use ten minutes. Existing workflows can have a different trigger, which the panel may display without an editable interval. Read **Settings Action Needs Attention** if a save fails.

Checks can report new permitted completed results and failures and follow due tasks and watches. A quiet interval can finish without a message. A native workflow, Request or Decision update can wake an owned watch even if the interval is paused. To pause recurring checks while keeping the same Assistant, turn off **Run Automatically** and save.

**Disable** pauses automatic intake and clears the Assistant designation. The old Agent, Chat and records remain. From **Your Assistant Is Paused**, **Enable Assistant** can provision a new Agent and Chat with default automatic checks. **Assistant tasks** shows the current speaker's assignments, so the new panel can be empty even when the old Agent had active work.

Before resubmitting, open the previous Assistant's Chat from Branches and inspect its assignments' linked Requests or executions. To return the Assistant role to an eligible existing Agent, open **Agent Settings** for that Agent in Branches. Turn on **Output App** if needed, then turn on **Ponderosa Speaker**. Choose **Move Speaker** if prompted and check the speaker name and task panel afterward. Review both schedules when moving a speaker. A workflow can be configured to pause when it loses that role.
