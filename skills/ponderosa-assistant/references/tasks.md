# Tasks, watches and recovery

## Persist an assignment

1. Use `ponderosa_assistant_task` with `operation: "get"` for the task referenced by a continuation. If the assignment has no task, use `create` with the original attached human `communicationEventId`, desired outcome and acceptance criteria. Preserve constraints and the next action when helpful. Do not invent a source ID.
2. Update the same task with its current `revision`, progress, exact evidence and next action. On a revision conflict reload it and integrate the current instructions before updating. Task pause, resume and cancellation belong to the operator.
3. Use tracked managed Requests for workers. Review the exact accepted result in task `get` before recording `resultEvidence` or reporting completion. An idle Assistant-owned worker with no remaining work or children may be eligible for `retireWorker`, which retains its history and results.
4. Apply corrections to the same task, using the authorized feedback event and current revision. If the correction calls for independent review, use `reviewCorrection` with the exact reviewer. Use `reworkCorrection` with the completed changes-required review's Request ID, then review the new verified result before completing.

## Register and handle a watch

| Need | Watch target and handling |
| --- | --- |
| Worker completion or attention | Use the exact Request ID with `event: "terminal"` or `"attention"`. For relayed work, use the Request from this Assistant's workspace receipt. |
| Human Decision or Branch execution | Use the exact Decision ID, or the execution ID with its Branch and version IDs. Test/start already record a terminal execution watch in the same transaction. An attention watch can surface an execution waiting at a human gate. |
| Scheduled external lookup | Confirm the named external grant and a working authorized connector. Use target `kind: "external"`, its grant ID and `event: "poll"`. Set `cadenceMs` with `nextCheckAt`, or use `recurrence` with a five-field cron expression and timezone. An omitted timezone uses the saved operator zone if available. On a `check_due` wake, call `checked` with its exact evidence ID after verifying a successful check, even when there is no change. |
| Gmail on arrival | Discover the configured grant with the task's `host` / `grants` action. Use target `kind: "gmail_arrival"` with the returned ID and `mailboxId`, the intended query and `event: "arrival"`. A disconnected watch needs the operator to restore its connection. Ask before substituting scheduled search for arrival. |
| One-time Request checkpoint | Register a terminal Request watch with `checkpoint: {dueAt,policy:"observe"}`. On `native_check_due`, call `checkpoint` with that evidence ID. Use `retry_unstarted` only with `follow_through` for an eligible managed Request with a native deadline at or before the checkpoint. The host decides whether the work was unstarted and replaceable. |

Choose the commitment `notify`, `follow_through` or `needs_user` that matches the request. Keep the watch receipt. Native Request, Decision and execution updates can wake a task while the carrier schedule is paused. Periodic external checks depend on automatic check intake. On a wake, load the exact task and current evidence, then perform the authorized next action. For a meaningful watch change use `notify` with its evidence ID. For a direct worker milestone use `ponderosa_message` with the exact `terminalResults` Request IDs and versions, as permitted. A publication receipt, including a replay, already accounts for that delivery.

## Reconcile uncertain work

- Verify the task revision, latest accepted result, and exact Request or execution status before taking action. Prefer the current accepted result over an obsolete checkpoint wake. If a checkpoint returns a replacement Request, only that successor can supply the replacement result. Never start a parallel replacement for active or uncertain work.
- For additional files or remote actions, use `operation: "host"` on the owned task with `host: {action:"grants"}`. Use granted target names and relative paths for file operations. A create uses an explicit stable key. For a named SSH target use an argument array and a stable key. Setup and revocation depend on the operator's host configuration.
- For a lost confirmation, use `host: {action:"receipt",key:...}` with the original key where applicable. An SSH disconnect or unconfirmed file create can leave the effect unknown. Inspect the target through authorized read-only evidence before any fresh attempt. Record unresolved uncertainty and the action needed to reconcile it.
- Close the task once its acceptance criteria are verified and its result is recorded. Keep routine worker chatter in the trace and share the outcome, verification and accessible links.
