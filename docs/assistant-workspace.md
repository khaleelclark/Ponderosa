# Assistant workspace actions and proactive checks

Assistant uses the same runtime tools as other Agents; designating a speaker does
not grant access. Human Settings control **Read project status**, **Create Chats**,
and **Start work across Projects** in the existing installation/product/Branch/
Chat/Agent/Run capability hierarchy. Unrestricted tools remain available by
default, as required by the human-access model. Destination product, Chat and
Agent restrictions also apply. Agent tools cannot edit these policies. Revoking
access is checked at each call, including an already-running provider session.
Memory, browser grants and communication-history retrieval are unchanged.

- `ponderosa_workspace_projects` returns at most 50 registered Chats with up to
  50 visible Agents each. Use the returned `afterId` while `hasMore` is true.
  Each Chat also returns `hasMoreAgents` and, when needed, `afterAgentId`.
  Pass that Chat's `chatId` and returned `afterAgentId` to page its Agents in
  stable ID order; omit `afterAgentId` to restart that Chat's Agent listing.
  `afterId` cannot be combined with `chatId`, and `afterAgentId` requires `chatId`.
  Each page rechecks current human settings and resource ownership. Cursors are
  positions, not snapshots: removed/restricted Agents disappear, and newly added
  Agents before a consumed cursor appear when the listing is restarted.
  Restricted Chats/Agents and execution-owned temporary resources are omitted.
- `ponderosa_workspace_create_chat` creates a managed empty Chat, with an explicit
  label, configured engine and idempotency key. It accepts no host path or access
  settings. A stable key recovers the original result; changed input conflicts.
- `ponderosa_workspace_start_work` takes a Chat ID, task text and stable key. Use
  an existing Agent ID, or a title/engine to create a tracked idle Agent. New Agent
  creation also respects the source managed-Agent creation restriction. The
  scheduler starts ordinary next-Run work; it never interrupts existing work.

Workspace work requests preserve the accepted task text, including leading and
trailing whitespace. Nonempty/UTF-8 byte bounds still apply; identifier and label
normalization does not rewrite the authored task carried by the relay.

Each mutation returns a durable `workspace_agent_actions` receipt with its source
Agent and Run. New Agents retain immutable spawner provenance. The destination
receives a system-authored `workspace-relay` Communication with the exact original
text and structured origin receipt; it does not impersonate a human or turn the
source Agent into a member of the destination Chat. A destination-scoped tracked Request, its next-Run activation, new Agent and
start receipt commit atomically. The worker completes that Request normally; a
subsequent Assistant check can report its canonical result. The host relay has no
cross-Chat peer reply route or fabricated human requester. Chat creation uses the existing durable managed
folder/Chat idempotency path. A Chat accepted before cancellation may finish
creation; its same-key receipt recovers the result without starting extra work.
Normal project/Chat deletion and provider admission remain authoritative.

## Workspace navigation

Assistant opens within the main workspace from the compact left navigation beside
Inbox. The global `/assistant` bookmark enters `/branches?assistant=1`; designated
individual Output Agent URLs at `/apps/<agentId>` keep their standalone purpose.
Returning to the previous Core Chat retains its exact view and unsent draft.

## Speaker roles and workflow scheduling

Changing or removing a speaker role preserves workflow scheduling by default.
Developers can explicitly set `policy.pauseOnSpeakerRemoval: true` in the workflow
Settings and publish it to opt that workflow into pausing automatic intake on
speaker removal. An absent or false value leaves its schedule intact. The setting
is validated and preserved by portable workflow export and installation.

Newly generated dedicated Assistant-check workflows explicitly opt in. Existing
workflows and historical paused schedules are not rewritten or silently resumed.
A speaker change does not enable or reschedule the new speaker's workflow.
Explicitly disabling Assistant still pauses its automatic intake.

## Proactive checks

Fresh default Assistant workflows run every ten minutes. Output Settings changes
the real workflow interval and automatic state. The default Step asks the speaker
to call `ponderosa_assistant_check`, then complete its workflow Request. It does
not require a user message when no useful changes exist. Human-edited workflows
are not silently rewritten; existing workflows can use the same tool/instructions.

The check reads explicit completed task results or explicit `taskDelivery: final`
communications, failed Runs and blocked/failed/unavailable/unknown task outcomes.
A successful provider Run alone is not claimed as completed work. Summaries retain
canonical evidence IDs, Project/Chat/Agent ownership and the original result text
(up to 300 characters per source). Only explicit result summaries and status fields enter the digest. It does not
infer project correctness or retrieve conversation histories, memory, arbitrary
host files or external issue trackers.

Only the current speaker can publish this digest. Source and destination read
settings are checked. Checks exclude the speaker's own outcomes to prevent its reports becoming new
report inputs; other Agents in the same Project remain eligible. A monotonic, trigger-maintained source index and durable cursor scan at most
200 source records, batch at most 50 changes and report backlog with `hasMore`.
The source index contains new canonical outcomes after this feature is installed.
New speaker designations start at the current source sequence; existing speakers
start with new outcomes observed since this feature was installed. Older historical
backlogs are not replayed, and equal/backward timestamps cannot skip new outcomes.
Events skipped while access is restricted are not reported later as new activity. New events after an explicit grant can be reported. Unchanged
sources never repeat after restart. New changes after a report wait until the
configured interval elapses, so repeated tool calls cannot flood the user.

Reports are ordinary canonical private replies from the speaker. The existing
notification journal applies global direct-response settings and Agent/Chat
all/attention/muted settings. Default settings create quiet unread activity with
no notification/tag; enabling relevant alerts creates the chosen notification.
Opening/marking the report read clears its unread projection. The tool's returned
publication receipt must not be echoed through another message tool.

## Tasks and host grants

Open **Tasks** in Assistant chat to see the requested outcome, acceptance criteria,
progress, next action and evidence. Pause or cancel from the task panel. Native
Branches, Request and Decision updates wake owned watches even with the Assistant
schedule paused. The configured interval also checks open tasks and due external
watches.

For additional file locations, named SSH targets or external watches, set
`PONDEROSA_ASSISTANT_HOST_CONFIG` in the Engine service environment to the
absolute path of an operator-managed JSON file. Bind the grants to the current
Assistant speaker's Agent ID. The Engine account or root must own the file, and
group and other users must have no write access. For example:

```json
{
  "agentId": "assistant-agent-id",
  "files": {
    "samples": {"root": "/srv/assistant/samples", "create": true}
  },
  "ssh": {
    "render": {"alias": "render-test", "workingDirectory": "/srv/render"}
  },
  "external": {
    "render-queue": "Read the render queue with the authorized connector"
  }
}
```

The Assistant discovers these grants from its owned task. File grants allow
listing and reading text under the named root. Set `create` to allow creating
new text files. File operations refuse symlink escapes. The provider's native
file and shell permissions still come from its own runtime and OS account.
Use an OS account or provider sandbox with the boundary you want to enforce.

Set up the SSH alias, trusted host key and identity using OpenSSH under the
Engine account. An SSH grant may specify an absolute `configFile` for a
separate operator-managed OpenSSH configuration. The Engine uses noninteractive
authentication and runs the requested executable and arguments in the configured
remote directory. The task records the attempted action and its result. An
interrupted connection can leave an unknown outcome. Inspect that attempt before
starting another.

An external entry names a source the Assistant may check through a tool it
already has permission to use. The watch stores the check cadence and the next
check. Add, change or remove grants by atomically replacing the JSON file. The
Engine rechecks grants on subsequent managed calls, including in an active Run.

### Gmail arrival watches

The Gmail arrival source is opt-in. It needs the Gmail and Pub/Sub APIs, a
topic in the Gmail OAuth client's Google Cloud project, and a dedicated pull
subscription to that topic. Give `gmail-api-push@system.gserviceaccount.com`
permission to publish to the topic. Give the pull identity permission to consume
from the subscription. The Engine connects outbound and needs no public webhook.
[Gmail push setup](https://developers.google.com/workspace/gmail/api/guides/push)

Add `gmailArrival` to the Assistant host grant file.

```json
{
  "agentId": "assistant-agent-id",
  "gmailArrival": {
    "id": "gmail-arrival-v1",
    "mailboxId": "assistant-mailbox",
    "email": "operator@example.com",
    "topic": "projects/example-project/topics/assistant-gmail",
    "subscription": "projects/example-project/subscriptions/assistant-gmail-pull",
    "gmailCredentialFile": "/srv/assistant/private/gmail-oauth.json",
    "pubsubCredentialFile": "/srv/assistant/private/pubsub-oauth.json"
  }
}
```

Each externally managed credential file contains `client_id`, `client_secret`,
and `refresh_token`. On Unix, keep it at mode `0600` or stricter, owned by the
Engine account or root. Use separate OAuth grants with exactly
`https://www.googleapis.com/auth/gmail.readonly` and
`https://www.googleapis.com/auth/pubsub`. The Gmail account must match
`email`. Keep credential files outside shared workspaces. Use a new grant ID
when changing the mailbox or subscription binding.

An available source lets the Assistant start a task watch for a Gmail search
query. Each watch covers matching inbox arrivals from its own creation time.
Notification hints and task checkpoints survive restart and lease renewal.
When Gmail expires a history cursor, the Engine rescans the matching inbox
from that watch's start and deduplicates against its saved receipts. Recovery
covers mail still in the inbox. Removing the grant stops Engine reads and
renewals. The existing Google-side lease expires separately. A disconnected
watch shows **Needs connection** and keeps its checkpoint.
[Gmail history recovery](https://developers.google.com/workspace/gmail/api/guides/sync)

## Verification and limits

`tests/branches/assistant-workspace.test.mjs` uses inert controlled adapters and the
real loopback server/scheduler to prove cross-project grant allow/deny, source
provenance, replay/conflicts, actual scheduled completion/issue reports, quiet
checks, configurable cadence, notification choices, repeated-call suppression,
restart deduplication and exact schema upgrade/refusal. It advances only the
fixture source's due marker rather than waiting ten real minutes.

This is the cross-project/action/report slice. No native audio/call latency,
real-provider inference, complete UI streaming, subjective panel acceptance,
API-key mode is qualified here. Portable output/speaker import review is covered
separately in [portable output roles](portable-output-roles.md).
Independent review and integrated-candidate checks remain required.

## Inbox rename

Inbox now names the feed's components, route kind, DTOs, API (`/api/inbox`), query
keys, source/reply helpers and projection methods. `/messages` remains the stable
browser entry point, and `messages:composer:*` saved-draft keys retain existing
user selections. Persisted SQL `all_chat_feed_projection` and its index names
remain intentionally stable storage identities, not product terminology. Reviewer-found banner, return-navigation, cursor-error and timeline accessibility
labels now use Inbox. Generic **All Chats** and
**All Agents** workspace nouns describe separate directory views and are unchanged.

## Output settings feedback

Assistant and standalone output apps share the named Settings dialog. Schedule
and model save errors appear inside that dialog while it is open, so keyboard
and screen-reader users can discover the actual failure without leaving Settings.
Closing Settings keeps an unresolved error visible in the output app. Output
titles wrap to leave the Ponderosa and Settings controls reachable on narrow screens.

These source contracts and focused checks do not establish complete accessibility,
performance or blind-panel acceptance; see [remaining UI acceptance](ui-acceptance-remaining.md).
