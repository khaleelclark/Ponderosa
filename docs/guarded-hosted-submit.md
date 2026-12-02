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

## Custom controls contract for Job Radar

The authenticated callback accepts `{"kind":"capabilities"}` and returns `{"assertions":"hosted-submit-controls-v1"}`. Require that value before sending a plan with custom controls. An older Engine can ignore unrecognized plan fields. Hold the application if discovery fails. For a custom plan, include the following optional `assertions` alongside the existing plan keys and include them in Job Radar's reviewed packet. Send identical assertion data on bind and submit. Ponderosa canonicalizes the typed assertions and includes them in its durable `hosted-submit-v2` packet digest.

```json
[
  {
    "kind": "choice",
    "group": "#eligibility",
    "state": "pressed",
    "options": [
      {"selector": "#yes", "selected": false},
      {"selector": "#no", "selected": true}
    ]
  },
  {
    "kind": "autocomplete",
    "widget": "#city-picker",
    "input": "[role=combobox]",
    "value": "Example City",
    "commitment": {"kind": "hidden-value", "selector": "input[type=hidden][name=cityId]", "value": "city-123"}
  }
]
```

- **Choice groups.** The group selector is unique within the application container. List every option of the configured kind in DOM order, with its own unique selector scoped to that group. Use `pressed` for buttons with `aria-pressed`, `radio`, `checkbox` or `switch` for the corresponding explicit role with `aria-checked`, and `option` for `role=option` with `aria-selected`. The option state must explicitly read `true` or `false`. Single choice requires exactly one selected option. Set `"multiple":true` for an intentional multi-choice group and enumerate all selected and unselected options. Include native backing checkboxes or radios in `fields` when they carry an approved answer. A backing checkbox can have the same state for a blank answer and an explicit No, so include the pressed pair too.
- **Autocomplete and custom selects.** The widget selector is unique within the container. Both the text/search input with `role=combobox` and the separate commitment marker must be unique inside that widget. At submit the input must have `aria-expanded="false"` and the exact approved display value. `hidden-value` checks the value of a native hidden input. `chip` requires a visible marker outside the listbox with an exact `data-value`. `option` requires the sole `aria-selected="true"` option in the widget's listbox referenced by the input's `aria-controls`. The option identity comes from its `data-value` or, if absent or empty, its `id`. Job Radar must establish that the chosen marker tracks a committed selection for the specific widget. A highlighted suggestion and matching typed text alone are insufficient.
- **Binding.** Resolved group, input, option and marker nodes must exist at bind. Use stable selectors that can resolve before selection when possible, and keep the exact same document and Run grant throughout preparation. When the site creates its marker only upon commitment, bind after approved preparation and verify that the marker persists. A replacement, relabeling, unexpected choice inventory, or changed state holds dispatch. If the widget does not expose a stable marker, keep that picker pending until its behavior is verified.
- **Outcomes.** Approval, artifact hashing, native checks, and the one-shot click still use the existing callback. An uncertain result spends the attempt. Reconcile it without replay. Job Radar owns employer confirmation and Tracker recording. Qualify the exact employer widget's marker before enabling automated dispatch.

## Read-only response observation

The existing authenticated capabilities request also advertises `"observation":"hosted-response-v1"`. On `kind: "submit"` only, the trusted caller may add an `observe` object separate from the `plan`. This leaves the existing packet digest and durable click record format intact.

```json
{
  "url": "https://employer.example/api/application",
  "method": "POST",
  "requestEquals": {"operationName": "SubmitApplication"},
  "requestPaths": ["operationName", "variables.postingId"],
  "responsePaths": ["data.result.kind"],
  "responsePresencePaths": ["data.messages", "data.messages.candidate", "errors"]
}
```

- Use one exact same-origin HTTPS URL and one method. Each path list and the exact scalar request filters support up to 16 entries. Dot paths use letters, numbers, underscores, dollar signs or hyphens in each segment. Value paths may return strings up to 1 KiB, finite numbers, booleans or null. Missing values are omitted from the nested maps. A requested value that resolves to a container invalidates the observation. Presence paths return a flat map with `missing`, `null` or `present`.
- A single complete matching exchange can add `observation` to the `dispatched` result. Its fields are `attemptId`, `packetSha256`, `pageId`, `documentUrl`, `requestId`, `url`, `status` (HTTP), `receivedAt` (UTC timestamp), `request`, `response` and `responsePresence`. The Engine returns it only to the authenticated caller and writes the same durable click record as before.
- The browser reads from the existing CDP session. It checks the original top-level frame and loader, exact method and URL, request filters, and live authority. It only considers requests initiated after the click began. The observation takes up to 12 seconds within the approval deadline. JSON request and response bodies are capped at 64 KiB. Navigation, ambiguous matches, unavailable data and timeout leave `observation` absent. The operation never repeats the click.
- Job Radar owns interpretation. It should verify the observation belongs to the exact approved posting and attempt, then evaluate its employer-specific success and blocking rules. Hold for reconciliation if the observation is missing or inconclusive. Record to Tracker only after affirmative acceptance.
