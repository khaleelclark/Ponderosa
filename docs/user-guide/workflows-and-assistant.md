# Workflows and Assistant

[User guide](README.md)

## Try a workflow in Branches

A workflow is a saved series of steps and a rule for when it starts. In a build with Branches, choose **Open Ponderosa Branches** in Engine or open `/branches` at the Engine's web address. The **Workflows** workspace is separate from ordinary Chats.

1. On an empty Workflows home, choose **Try an example**. It opens the published **Approve a sample request** workflow. The example needs neither a provider account nor a working folder.
2. Choose **Run once** in the workflow header or **Workflow Actions**. Leave **Run Input** empty and confirm **Run once**.
3. Under **Selected Run**, choose **Approve**. Check for **Sample request approved** and a completed execution.
4. Open **Executions** (shown as **Runs** in compact navigation) to revisit the Run and inspect the completed step.

To build your own, choose **New Workflow**, enter a **Workflow Name**, and choose **Create**. In **Workflow**, use the canvas or outline to add a step after the trigger. **Approval** is a useful first step. **Agent Task** needs a configured provider and an Agent setup appropriate to the workflow. The **Step Settings** inspector shows missing fields. Choose **Review changes**, review the effects and choose **Publish workflow**. A published version is what scheduled Runs use. If you have unpublished edits, read the Run dialog to confirm which version will run.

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

Use Assistant Chat for an immediate request. For longer work, open **Assistant tasks**, enter a **New assignment**, and choose **Add assignment**. Include the outcome, what counts as complete, and any scope constraints. For example, “Compare the two sample notes from the named test Chat and give me three differences, with the filename for each. Use only that Chat.” Open the recorded task to check its owner, acceptance criteria, progress and evidence. Use **Add correction**, the pause or resume action, or **Cancel task** as appropriate. A queued assignment is a receipt of intake. Check for execution or a completed outcome afterward.

Assistant can read permitted project status, create a Chat or start tracked work across Projects when current tool permissions allow it. Name the intended Chat and check the result or receipt before repeating the request. Access to additional host files, named SSH targets and external watches depends on operator configuration. Gmail arrival watches additionally require operator-provisioned Gmail and Pub/Sub credentials, a topic, and a pull subscription. [Assistant host grants](../assistant-workspace.md#tasks-and-host-grants) · [Gmail arrival watch prerequisites](../assistant-workspace.md#gmail-arrival-watches)

If the handset is available, open a call and use **Start Call** when prompted. The provider, device audio and browser permissions determine availability. Use **Mute Microphone**, **Transcript** for typed input or review, and **End Call** when you are done. Check the call receipt if a turn was interrupted or unconfirmed before sending the same instruction again. [Call drafts and retries](../ui-detail-reference.md#call-drafts-and-retry)

## Change automatic Assistant checks

Open **Settings** from Assistant. Set **Assistant Instructions**, **Provider** and **Model** with their respective save buttons. Under **Automatic Checks**, select **Run Automatically**, set **Check Every (Minutes)** when available, and choose **Save Schedule**. Fresh default checks use ten minutes. Existing workflows can have a different trigger, which the panel may display without an editable interval. Read **Settings Action Needs Attention** if a save fails.

Checks can report new permitted completed results and failures and follow due tasks and watches. A quiet interval can finish without a message. A native workflow, Request or Decision update can wake an owned watch even if the interval is paused. To pause recurring checks, turn off **Run Automatically** and save. **Disable** removes the Assistant role and pauses its automatic intake while preserving the Agent and conversation history. Changing a speaker role normally preserves other workflow schedules unless that workflow opts in to pause on removal.
