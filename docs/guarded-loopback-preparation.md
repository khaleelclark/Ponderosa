# Guarded preparation fixture for Job Radar

This is the Engine’s disposable fixture contract. It qualifies the preparation and one-request transport in hosted Chromium. Real employer forms, live credentials, external uploads, page-authored JavaScript and live Tracker activity are outside this contract.

## Discovery and ownership

Use the existing authenticated loopback Engine route `POST /internal/guarded-browser-fixture` with the approved fixture token. The Engine and broker need the same exact configured loopback origin and native fixture transport. The Engine also requires `PONDEROSA_GUARDED_FIXTURE_SCOPE=projectId:chatId:agentId` for exactly one isolated test scope. Without a valid scope the route is absent. A request with any other project, Chat, or Agent is refused even when its token is valid. The token is a private host integration credential. Keep it out of Agent tools, browser pages and provider input.

Send `kind: "capabilities"` with the authorized Agent, active Run and Chat identifiers. Discovery works with the browser closed. Binding, preparation, submission and attempt queries still require the Run’s current Chat Browser grant. The supported fixture reports `guarded-loopback-preparation-v1` and `liveEmployerForms: false`. Missing capability or a response without that exact version means hold the preparation. The response does not grant permission to fill or send.

Radar owns the approval Decision, approved packet and stable attempt identity. Reuse the saved Decision through recovery. Start an isolated hosted disposable browser and use `bind` for the exact posting and session epoch. Keep the returned binding with the packet. The packet hash includes Agent, Run, Chat, session and control epoch, page and binding IDs, exact posting and destination, revision, sorted fields, and reviewed artifact ID and digest.

## Preparation and final action

The supported document has the exact fixture CSP, one top-level multipart form and an unnamed submit button with no overrides. It supports named text controls, an exact enabled native select option or a static location suggestion, and one managed file input. For suggestions, include both `location` and `selected-location` in the approved fields. The form must offer a unique enabled matching datalist option and one hidden backing control with the latter name. The Engine commits the visible value and the exact approved JSON `{"name":"<selected location>"}`, then rechecks both through final release. No location query leaves the renderer. The select is part of the prepared document. An asynchronously populated employer autocomplete is outside this scope. A scoped, newly opened test Chat browser uses hosted automation when the operator API requests the exact loopback posting with Remember sign-ins off. Close a sealed browser with `kind: "close"` and the original session and control epoch while its Run still has control. No browser upload endpoint is admitted during preparation. File assignment stays local to the hosted browser until final release.

Call `prepare` with the approved packet. A `prepared` result means the bound controls and file digest were verified while browser network interception stayed active. Normal browser input cannot take over that prepared page. Revalidate the exact packet and current authority with `submit`. The Engine persists the one-use attempt fence before releasing the final action. The broker verifies the still-bound controls and file again. Chromium’s exact paused request receives a synthetic response locally and the host sends the verified multipart bytes once on a fresh HTTP connection. Redirects are discarded and the transport never retries a POST. The authorized endpoint must be the configured loopback fixture.

## Evidence and recovery

`read_attempt` accepts the exact original packet with a currently authorized caller and never dispatches or reads the browser. `unfenced` means there was no release fence at the instant of that read. An in-flight request could still reach its fence. `fenced` means the release fence exists, even when receipt observation is missing. A normal acceptance may include an exact verified `observation`. A lost acknowledgement or an ambiguous response after fencing cannot authorize a repeat.

Use read-only receipt reconciliation after an ambiguous result. A later missing receipt is not proof that the employer did not commit. A release fence survives app restart and browser replacement. The Engine query still requires the original active Run and its in-memory Chat Browser grant. When a restart or Run replacement removes that authority, keep the application held for authorized receipt reconciliation. An authorization refusal from `read_attempt` provides no evidence about release. The caller must not create a replacement attempt for a fenced application while its outcome is unresolved.

## Release scope

The new transport applies only to the prepared loopback fixture. Keep the existing ordinary hosted and paired Chrome final-action contracts. The legacy native fixture’s dropped-response reproduction remains useful for seeing Chromium’s transport retries. Do not use a deduplicating fixture to qualify physical request counts.

On an employer path, qualify network confinement independently of page actions, including worker, frame, redirect and upload behavior. The Lever API documentation describes distinct application and file-upload endpoints. That does not establish the network contract or idempotency of a hosted employer page. Do not select this fixture capability for a live approval.
