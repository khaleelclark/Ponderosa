# Guarded final click in the ordinary hosted browser

Job Radar owns application review, explicit approval, preparation, employer confirmation, and Tracker recording. Ponderosa owns the one-shot final click in the already-open ordinary hosted browser. The page can load its own resources and run its normal JavaScript, including a separate upload from the regular managed attachment control.

## Contract for Job Radar

The host-only endpoint is `POST http://127.0.0.1:8789/internal/guarded-hosted-submit` on Pine Dev. It is disabled unless the Engine is configured with `PONDEROSA_GUARDED_HOSTED_SUBMIT_TOKEN_SHA256`. Only the trusted Job Radar backend should receive the matching bearer. Keep it out of Agent prompts, browser content, responses, and logs. This endpoint trusts that backend to enforce the reviewed Decision and exact packet before using the bearer. A packet hash supplied by an Agent is insufficient authority.

Both operations take `agentId`, `runId`, `conversationId`, `sessionId`, `controlEpoch`, and the same `plan`. The ordinary Chat browser must have an active grant to that exact scheduler Run, use hosted disposable mode, and be out of manual or private sign-in mode. Keep the posting open in the same active tab. A handoff or reload invalidates a binding.

```json
{
  "url": "https://employer.example/jobs/123/application",
  "container": "#application",
  "submit": "button[type=submit]",
  "fields": [
    {"selector": "input[name=email]", "value": "approved@example.net"},
    {"selector": "input[name=location][value=remote]", "value": "remote", "checked": true},
    {"selector": "input[name=location][value=office]", "value": "office", "checked": false}
  ],
  "artifact": {"selector": "input[type=file]", "id": "managed-artifact-id", "sha256": "<64 lowercase hex>"},
  "ready": "[data-upload-complete=true]"
}
```

- **Prepare.** Map the blank public posting read-only and compare its controls to the reviewed package. After explicit approval, `kind: "bind"` binds the exact top-level URL, live document, application container, controls and plan. It returns `{id, pageId}`. Selectors are unique CSS selectors, scoped to the container except for the container selector. Unrelated frames can load normally. Map one live file input and include each populated standard control, including the exact option state for radio and checkbox controls. The optional ready selector can attest a page-specific prerequisite such as an observed upload completion indicator.
- **Dispatch.** Use Job Radar's existing `beginAttempt` to claim the stable attempt before applying answers or assigning the résumé. Use the same browser grant and normal hosted actions for preparation, including the exact managed artifact with the normal browser upload action. Only the approved packet may be applied. File selection and field changes can contact the employer immediately. Stop on an unexpected control, normalization, challenge or upload result. Call `kind: "submit"` once with the same `plan`, the returned `binding`, the stable 64-hex `attemptId`, the immutable Radar packet hash as `approvalSha256`, and `expiresAt` in Unix milliseconds. The Engine validates the live Run and artifact, spends the attempt durably, and sends one guarded click only if the original document, controls, values and retained file still match.
- **Observe.** `{status:"dispatched", attemptId, packetSha256}` records that Chrome acknowledged invoking the bound button. It is evidence of a browser action only. Use the still-open browser and the exact posting's employer-specific confirmation rule to determine acceptance. Persist the affirmative evidence bound to the Radar attempt, destination, revision and packet before calling Tracker. A timeout, inconclusive confirmation, `uncertain`, or missing callback response holds the attempt for reconciliation. A `blocked` response indicates a pre-claim refusal; earlier field or upload activity may still have occurred. Keep existing stable attempt IDs and never resend an uncertain attempt using a new ID. The mode-0600 claim and dispatch record under Engine state provide local reconciliation evidence without retaining answers or file contents.

The supported final click is a native HTML button or submit input in the top-level application DOM, including inside a JavaScript-managed section. The document must still retain the selected file for byte verification. A site that clears the input after upload, hides the required controls in a separate frame or shadow root, needs a trusted pointer event, or changes bound control identity requires an explicit compatibility check and may be held. Each site controls its own script, upload destinations and network behavior. One Ponderosa click can lead to multiple site or Chrome requests. The application-level path never retries a final click.
