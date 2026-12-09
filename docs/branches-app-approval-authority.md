# Job Radar approval authority

Ponderosa routes Chat, Needs Attention, Notifications and app approval through the existing Branches Engine Decision endpoint. An older client that sends only the option receives HTTP 409 for covered Decisions. Read an exact Decision through `GET /api/branches/engine/decisions?id=...`. Only `appApproval.state = current` permits an approval. Send `POST /api/branches/engine/decisions/:id/respond` with its displayed `optionId` and packet revision, for example `{"optionId":"approve","appRevision":{"revision":10,"reviewHash":"<packet hash>"}}`. Read the same Decision after a rejection, timeout or dropped reply. A saved app receipt is the approval result. Workflow gates continue to use their own gate revision and command key.

## Host configuration

Pin `PONDEROSA_JOB_RADAR_BRANCH_ID` to the existing Job Radar application Branch before putting the candidate behind ingress. This is the ownership boundary for unscoped, blocking approval Decisions in persistent Chats on that Branch. Check the exact legacy Decision's owner privately when installing the configuration. Preserve this pin through app outages and rollback planning. Missing service URL or credentials on a pinned Branch leave approvals unavailable. A deployment without the Branch pin cannot identify legacy Job Radar prompts by their canonical owner.

Set `PONDEROSA_JOB_RADAR_APPROVAL_ORIGIN` to the private Job Radar HTTP listener on `127.0.0.1` or `[::1]` with an explicit port. Provide `PONDEROSA_JOB_RADAR_APPROVAL_TOKEN` through the host's private environment and verify it in Job Radar. Avoid forwarding this listener or credential through ingress. Ponderosa sends one request per operation, rejects redirects and limits the response size and time. Leave the application flow held until the owner side below has passed qualification.

## Job Radar owner implementation

Add the authenticated `/internal/branches/approval` endpoint in Job Radar. It receives the exact `branchId`, `projectId`, `chatId`, `agentId` and `decisionId` as GET query parameters. POST receives those fields plus `revision`, `reviewHash` and the exact `optionId` of the single option labeled Approve. Echo all five owner fields in verified responses. Verify the option against the immutable Ponderosa prompt. The scoped Decisions collection without an exact ID can supply those options without calling the authority endpoint again. Keep it within the same owner scope. Resolve the Decision ID using Radar's existing `decision_ids` and immutable `packets` records. Require all owner fields to match their packet. Reuse the existing packet hash, document names and SHA-256 hashes. Do not derive authority from a Chat question, current UI selection or a client-supplied URL.

For POST, validate the operator and exact artifact access using the existing native application policy. Within the same SQLite transaction that records the receipt, recheck the Decision ID, current job revision, packet hash, owner, current eligibility and permission. Move these checks before the existing `domain.approve` replay return. The native app approval UI and this callback must share that transaction and idempotent receipt. Return the existing receipt for an exact approved-current replay. A newer revision requires a different Decision ID. Keep external submission and Tracker recording on their separately authorized paths. Avoid recursively calling the Branches response route from this internal endpoint.

| State | HTTP | Verified response fields in addition to the exact owner |
| --- | --- | --- |
| Current | GET 200, POST 409 for a changed binding | `state: "current"`, `revision`, `reviewHash`, `artifacts: [{name, sha256}]` |
| Superseded | GET 200, POST 409 | `state: "superseded"`, the original revision, hash and artifacts, optionally the authorized `currentDecisionId` and an original receipt |
| Resolved | GET or POST 200 | `state: "resolved"`, the exact revision, hash and artifacts, and `receipt: {id, approvedAt, optionId}` |
| Unknown or unavailable | 404, 403 or 503 | No approval evidence |

Use the existing durable approval ID and timestamp in the receipt. Ponderosa retains the verified settlement in its existing Decision journal, closes related open notices when it reconciles that Decision, and reuses the existing decision-response wake key for an approved receipt. A superseded record without a receipt produces no wake. The scoped Branch pin and the Job Radar owner endpoint are both needed for live acceptance. The repository fixture exercises the endpoint contract against a disposable SQLite owner and does not modify Job Radar.

## Read-only links from Job Radar

Set `PONDEROSA_JOB_RADAR_OPERATOR_ORIGIN` to the HTTPS origin where the operator opens Job Radar. Branches uses it to return to the existing application. Keep the private approval origin and token configured for the server-to-server lookup.

Job Radar issues `/branches?diagnostic=<opaque attempt reference>` for a blocked submission with evidence. Branches resolves the reference over an authenticated GET to `/internal/branches/diagnostic?attemptId=…`. The private response binds the attempt, packet revision, blocker and saved Run or delivery to the exact Job Radar Branch, Project, Chat and Agent. If the saved Run no longer resolves, Branches can open the saved delivery after verifying it belongs to the same Chat and Agent. The reference becomes unavailable when Radar retires the attempt or when the Branches owner is no longer accessible. The operator URL carries only the reference.

Job Radar Research links mark the exact workflow visit with `source=job-radar-research`. When Branches can read that visit, its return link uses the configured operator origin and the fixed `/#research` route.
