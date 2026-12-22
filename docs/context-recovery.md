# Explicit recovery of unmeasurable uncertain context

Ordinary continuation refuses unmeasurable retained context with
`context_recovery_required`. Recovery never replays an uncertain turn, revives a
terminal Request/Join, erases history, or changes human permissions.

## Admission and inspection

`GET /api/agents/:id/context-recoveries` returns native support, the exact eligible
unknown boundary, source evidence and any active hold/progress. It never opens or
probes a provider. Eligibility requires an accepted tracked native session, normal
contract hash and the exact latest injected source boundary. That source is either
an `outcome_unknown` Run, or a completed Run whose original turn was acknowledged
but whose injection remains `injecting` with an `outcome_unknown` steer. Completion
of the original turn does not settle that interruption. There must be no busy Run,
pause or context transition. Source evidence includes input/system hashes, event
position and attached Request IDs. Prior effects and native-tail completeness stay
explicitly unknown.

POST the same path with `idempotencyKey`, `expectedSessionId`,
`expectedSourceRunId`, `expectedToolContractHash` and
`acknowledgeUnknownEffects: true`. Arbitrary seeds/context are refused. SQLite binds
the original Agent/project/scope/session/Run/fence and retains an active dispatch
hold. The historical storage state is named `unsupported_fenced`; executable
progress and response code describe the actual recovery outcome.

Future input manifests retain the exact non-secret native launch contract: engine,
working-copy identity/path, model/effort/speed, tool schemas
and native restrictions. Exact system text is retained in the same input ledger.
The accepted-session event selects that record. Old capability tokens, credentials
and callback closures are never stored in the retained contract. Legacy sessions
without this record cannot be reconstructed from current settings or Chat.

## Assistant admission after a private memory change

An eligible private Chat memory update or forget records an exact retirement
receipt. Before admitting the next eligible saved Assistant input, the managed
context transition walks verified provider rollover ancestry and checks each
generation's exposure receipts and current authorization. The exception applies
to the exact retired source and previously disclosed version. A missing receipt,
an unrelated version change or revoked access holds the saved input with its
available reason. The transition rechecks the retained proof at reservation.

The replacement context excludes material covered by the retirement while the
same Assistant Agent and Chat keep their history. The transition works from the
original eligible input in queue order. A retained-memory hold is separate from
the explicit recovery of an unknown provider outcome described above. Inspect
the held input and use its supported continuation when offered. [Retained proof](../apps/server/src/local-memory.ts) · [Admission](../apps/server/src/context-transition-admission.ts)

## Workspace guidance and profile changes

Changing global instructions or the operator display name/handle retains the
accepted provider context, including when the edit occurs during a clean progress
Run. Before the next eligible input, the existing prompt-transition admission
uses the saved instructions and verified boundary to request a managed handoff.
Unsupported adapters, missing models, changed restrictions or mismatched boundaries
keep the original work queued for context review rather than silently reseeding it.

A legacy accepted session whose exact saved instructions are missing is now held
explicitly. Current settings and bounded Chat history cannot substitute for that
missing evidence. This is a compatibility limit, not a claim that all legacy
sessions retain their former admission behavior. An unknown or failed handoff is
not replayed automatically; context, history and the original queued work remain
retained under the existing recovery rules.

## Codex managed compaction

Codex support is `managed_compaction` with crash policy `hold_without_native_query`.
For a future retained contract, recovery performs:

1. Reserve the exact source once in SQLite (`reserved`).
2. Observe retained/recovered process-group exit (`drained`).
3. Reopen the same native session with its retained normal configuration. Current
   human restrictions must still match. There is no new Run,
   no replayed task, and no expired host-tool/elicitation capability.
4. Persist `native_started` before invoking the existing structured native Compact.
5. Require matching native compaction completion and fresh exact session occupancy.
6. Observe recovery-process exit, then persist `context_accepted` and the occupancy.

A failure becomes `held` where it can be durably recorded. Cleanup errors preserve
working-folder use and admission barriers until observed exit; diagnostics name
the cause. Unknown native results are never repeated. Same-key retries return the
record; different keys cannot replay an uncertain native compaction of that session.
No startup worker replays recovery. A crash leaving `reserved`, `drained` or
`native_started` requires reconciliation, not a fresh task turn.

`context_accepted` is context measurement acceptance only. It is not proof that
unknown original work completed, had no effects, or has enough headroom for another
turn. The response says `sourceWork: held_unknown`; original Runs, Requests, Joins,
injections and history remain unchanged. The active hold prevents dispatch until explicit dismissal. Acceptance references
the canonical context-usage event; after dismissal, independent new instructions
may continue on the same native session with that measurement, provided no newer
injection or unmetered native work invalidated it. Unknown original activations are
never requeued. Without acceptance, the original uncertainty guard stays intact. Successful context recovery returns
HTTP200 with `recoveredContext: true`; it never returns original-work success.
Other recorded phases return409. Ambiguous failures return503 and require exact-key
inspection before any further action.

POST `/api/agents/:id/context-recoveries/:recoveryId/stop` requests an exact live
recovery stop and drains its process. `stopRequested` acknowledges the request;
inspect GET for the settled phase. Shutdown and deletion also fence native input
and acceptance. There is no generic Agent task cancellation manufactured for a
command that owns no scheduler Run.

## Claude and legacy sessions

Claude also advertises `managed_compaction` with crash policy
`hold_without_native_query`. The streaming adapter dispatches the native
`/compact` command, correlates its submitted UUID with the native command
completion, and requires fresh session-bound context usage before acceptance.
See [Claude native command recovery](claude-native-command-recovery.md) for the
exact protocol and remaining qualification limits.

Legacy packets without a retained contract stay on the refusal path. The POST
records a hold and returns409 `provider_context_recovery_unsupported` without
launching a provider, replacing a session, changing permissions or accepting context.
Requiring an unchanged-context no-effects diagnostic turn is not a separate Bible
requirement; the supported managed-compaction path intentionally changes context.

POST `/api/agents/:id/context-recoveries/:recoveryId/dismiss` with
`acknowledgeStillBlocked: true` removes only a settled hold and returns
`recovered: false`. It never resolves prior effects or requeues original work. A successful accepted
measurement permits independent future work; without it the original context guard
remains. An in-progress/ambiguous native phase cannot be dismissed as settled.
Deletion removes recovery records through existing fenced cleanup ownership.

## Exact remaining reconciliation seam

The mapped Codex `thread/resume` result contains `thread.id` and model, without a
complete original turn/transcript/outcome boundary. `thread/compact/start` accepts
only `threadId` and returns an empty acknowledgement; it has no mapped client
operation key or result lookup after a crash. Completion and usage notifications
can certify an observed invocation, but cannot reconstruct an unseen original tail
or a lost invocation result. Original-work continuation exactly once therefore
needs a native source-turn outcome/transcript read and queryable operation identity.
Claude's mapped native compaction has the same remaining lost-operation
identity/result lookup limitation; an unknown command is never repeated.

A host replacement requires an immutable complete native transcript plus the
canonical journals. Authored Chat alone is insufficient after unseen native work.
These remain concrete missing interfaces; implemented retention/reservation/drain/
acceptance plumbing is no longer classified as blocked on a hypothetical primitive.
Tests/regressions are source only until the authorized combined execution phase.

An explicit Stop also reconciles an interrupted reservation after restart by
observing exact Agent process-group exit and recording `held`, without opening a
provider. A saved `nativeInvoked` marker remains: clearing process custody cannot
turn an unknown native compaction into permission to repeat it.

Accepted context measurements reference their canonical `context_usage` event by
sequence. Admission rechecks native session/contract, source fence, absence of a
newer injected Run, and absence of subsequent unmetered work; later text is accounted
for as a conservative tail estimate. The measurement is usable for an independent
new instruction after explicit hold dismissal. It never marks the old Run completed
or retries its original Activation/Request. This separation permits useful ongoing
work without inventing certainty about past effects.

Retained native commands and managed recovery require the accepted contract's
nonsecret observed authentication mode to match a current, unexpired native-auth
observation. Missing, unknown, stale or mismatched evidence holds the operation
before reopening or mutation; recheck native sign-in to renew an expired
observation. Old accepted packets are never rewritten, and their former selector
or a bare hash is not evidence of observed authentication. Historical packets
without this evidence cannot authorize retained commands or recovery; this does
not replace their session, replay work or authorize Context Refresh. Ordinary
turn compatibility and pause recovery keep their existing separate rules.
Fresh read-only commands without a retained session keep their existing path.
This observation is not an atomic lock against external credential changes.

### Browser command retention

The recovery control reads its existing exact Agent key directly from durable
browser storage. A denied read blocks a new request and displays the cause.
Before recovery POST, the key must be written and read back exactly; in-memory
preference fallbacks cannot authorize recovery. After a lost POST response, the
retained key permits only the existing status readback. A failed dismissal-key
clear reports that dismissal returned and requires status review, without
automatically repeating either mutation. This storage correction awaits the
consolidated validation pass.


## Claude idle native-process restart

An unexpected idle Claude process exit retains the accepted provider session.
Reopening uses that exact saved native ID with strict `--resume`, and waits for
the correlated native initialize success and a live process before admitting a
new task. Missing sessions, rejected initialization, exit and the existing finite
startup timeout fail closed and await owned-process drain. There is no automatic
fresh-session fallback, name/most-recent selection or task replay.

The initialize response does not echo a session ID. This readiness check relies
on Claude's documented specific-ID resume contract, qualified by a controlled
native valid/missing-session check. The later native system/init identity must
still match; it arrives after first input and is not a startup wait condition.
Active or uncertain original work retains its separate scheduler fences and
recovery rules. This is not a guarantee about arbitrary provider versions,
legacy session names, external filesystem effects or lost native operation outcomes.


## Capability grants without a context reset

Removing a capability restriction can use the existing managed handoff when the
Agent, Chat, working folder, model, effort, speed, instructions and memory-source
authorization still match. The source session produces its handoff with its
verified old, more restrictive tools and native limits. The verified replacement
receives the human-approved expanded tools. The runtime never changes the saved
human policy to reconstruct the old handoff contract.

This path requires a provable strict expansion and an exact old-contract match.
Combined settings drift, an unverifiable old contract or changing target access
holds the original work for context review. Memory revocation and restrictions
retain their existing independent safety checks; this is not permission to carry
revoked information forward or to reuse an incompatible tool set silently.

## Stop preserves context for new independent work

Stop still cancels the original task immediately and observes exact runtime cleanup.
It retains the Agent's accepted native session, input and history. It does not start
compaction, resume the task, undo effects or change access. A later independent
instruction stays queued before submission when that stopped context is unmeasured.
The existing Context recovery controls can compact the same session only after an
exact latest injected cancelled source, accepted Stop receipt and completed matching
cleanup operation are verified. Unknown input, changed scope/access, unsupported
contracts and uncertain native outcomes stay visibly held. Recovery accepts context
measurement only; the old Run/Requests/Joins and effects are not resolved or replayed.
After successful recovery and explicit settled-hold dismissal, the same queued new
instruction may continue with the retained context under unchanged settings.
Settings/voice transitions needing another handoff remain separately qualified.
A capability grant also stays held here: a cancelled source is not qualified for
a fresh settings handoff.
