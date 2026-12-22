# Documentation verification

Product baseline [PR #125](https://github.com/khaleelclark/Ponderosa/pull/125) at `4a9ac9334dfef3ea8036f80de1a57918a73167f1`. The checks below used Linux x64, Node 24.16.0, pnpm 11.10.0 and owned disposable data. Controlled providers exercise the application and its storage without a subscription account.

| Procedure | Observed result | Evidence path |
| --- | --- | --- |
| Source setup | Frozen dependency install, build, workspace typechecks and test discovery passed. The three packaging argument, CI pin and Debian dependency test files passed all 18 checks with dependencies installed. | Root package scripts, [test runner](../tests/shared/run-tests.mjs), [packaging arguments](../tests/installation-release/cli-arguments.test.mjs) |
| Create a Chat with a folder, attach files, archive and restore | Scoped folder validation, opening-message retry and archive protections passed. | [Chat creation tests](../tests/chats/creation.test.mjs) |
| Delegate and review work, respond to Decisions | Managed Agents, Join conditions, Decision continuation and prompt authority checks passed. | [Delegation tests](../tests/agents/delegation.test.mjs), [Decision tests](../tests/chats/decision-questions.test.mjs), [prompt fences](../tests/chats/prompt-fences.test.mjs) |
| Enable Assistant, inspect Chat work and authorize deletion | Controlled tests passed for provider setup, provisioning, naming, scoped access, Decision-bound deletion and restart. | [Assistant workspace tests](../tests/branches/assistant-workspace.test.mjs) |
| Run a Branch or pause and resume a schedule | Reviewed Run once and elapsed one-time schedule protections passed. | [Branches API tests](../tests/branches/api.test.mjs) |
| Computer Use, memory and notifications | The selected controlled session, memory configuration and notice reconciliation tests passed. The real Chroma case was skipped. | [Computer Use sessions](../tests/computer-use/session.test.mjs), [Memory config](../tests/memory/startup-config.test.mjs), [Notification reconciliation](../tests/agents/notification-reconciliation.test.mjs) |
| Open a Chat, find an Agent, save settings | On a disposable Chromium instance, the Chat composer, Agents view and Agent action menu opened. Global Agent Instructions saved, showed confirmation and persisted after reload. | [Browser fixture](../tests/branches/ui-qualification.mjs) |
| Discover bundled skills | Both packages passed `skills-ref validate skills/ponderosa` and `skills-ref validate skills/ponderosa-assistant` using the reference implementation at revision `83021e2be457a9b6679148719c1f6074f0ad975e`. The shared skill was visible to both roles. Assistant skill visibility followed the current task tool grant, including after restriction on the current speaker. Inert Codex and Claude tests passed active, queued and restarted Assistant work after an instructions change. | [Agent Skills specification](https://agentskills.io/specification), [Assistant workspace tests](../tests/branches/assistant-workspace.test.mjs) |
| Linux native bundle | Native bundle qualification passed 13 checks at draft revision `de35d38b12d80d4ffa76c21dff53ef35dc58f990`. All eight bundled skill files matched their source bytes. This is a staged Linux bundle check. | [Native qualification entry point](../packaging/verify-beta-bundle.mjs) |

Two extended browser checks failed on the baseline. The [Settings feedback check](../tests/workspace-navigation/settings-feedback-qualification.mjs) timed out waiting for a delayed save response. The [navigation check](../tests/workspace-navigation/core-navigation-startup-qualification.mjs) observed the desktop search value in the mobile drawer after resizing. These results leave the affected sequences unverified.

Live Codex and Claude accounts, populated-state upgrades, native Computer Use, installed-package behavior on macOS and Windows, and physical mobile remain unverified for this documentation baseline. See [maintenance](documentation-maintenance.md) for the scope and evidence to record when rechecking.

## Composed Assistant redesign candidate

The provisional reference and generated catalog use composed revision `66578aa06140c33346b5679e6f31473a9676d8e5`, tree `51d6c82247c4cefe327572d91abda70b84b5258d`. It contains native-first workflow management and the independently cleared Gateway, task follow-through and memory repairs. The focused lane results below retain their original scope. The specialist extension is pinned below. The local cumulative qualification candidate adds the net intake author changes through `3f0e9280f34e39f6ea4b565303594a4327c0a3a1` on top of `64c4df769fd74f25b4a18618dc7155024e32f485`. Its ordinary Send path uses a typed receipt only when the task target is ambiguous. Independent review, complete combined review and installed provider evidence are separate gates.

## Qualify changes to Assistant skill discovery

Run these checks on the exact candidate in a disposable installation. Record the installed manifest revision, provider, mode and active capability policy with each observation.

1. Open an ordinary Chat and the designated Assistant on both Codex and Claude. Verify the shared entrypoint is advertised in each. Verify the Assistant entrypoint follows the Assistant task grant. Repeat for the designated Assistant with that grant restricted.
2. Ask a short self-contained question. Record the skill-related bytes in the submitted prompt and any skill or reference reads. Then request an unfamiliar workflow change and a recoverable validation failure. Check that relevant installed references are actually read and the workflow uses native operations. Repeat in supported restricted modes and record any unavailable read path.
3. Repeat the discovery and reference read after an Engine restart, a supported provider switch, and normal context rollover. Check that holding or reusing a session preserves its existing authority and recovery behavior. Record provider sessions and transitions observed, including any required recovery.
4. Compare all installed skill files with candidate source, run the installed-bundle verifier, and run `node docs/technical-reference/generate-tool-reference.mjs --check`. Compare package identity with the documentation revision before recording results.

### Integrated package and restricted provider checks

Record the rebuilt integrated revision and installed manifest separately from lane-local builds. For each of Codex and Claude, retain a distinct restricted-mode trace showing the active policy, advertised entrypoint and an actual successful read of a packaged reference. Path advertisement and static packaging checks cover discovery and file presence. The integrated rebuild and the restricted read on each provider remain unverified until their respective receipts are available.

## Alder Crossing qualification

The baseline pilot exercised one manual run of the original temporary-resident graph with a synthetic board. The wrong-owner control rejected the Core Chat bindings at the resident step before publication or execution. That baseline establishes provenance and the rejection behavior. The redesign's controlled [Alder management fixture](../tests/branches/assistant-alder-management.test.mjs) uses a scripted provider and a separate synthetic graph. After building the test prerequisites, run:

```sh
node --import ./tests/shared/workspace-resolution.mjs --test tests/branches/assistant-alder-management.test.mjs
```

For integrated acceptance, use an isolated copy of the original graph. Send “Make the five residents remember the board” through ordinary Assistant Send. Record the version and binding at preflight and after publication, the persistent Chat and five Agent IDs, the wrong-owner rejection, and both terminal execution receipts. Verify that the second run reads the first run's board state for each of the same residents, replay returns the same IDs, the schedule stays disabled, and the user receives one verified result after the second run. See the pinned mounted replay below for controlled evidence of those conditions. Autonomous planning and retained context on installed providers require separate checks.

The controlled original-graph pilot passed at 1440×844 and 390×844 on the native-first composition `19c6b8509d5e7038f43df7fd889b3906d6d8b36a` with the mounted harness overlay. The source tree matches [PR #127](https://github.com/khaleelclark/Ponderosa/pull/127) at `f5126549eb8c096701ab222508c6fcb2d1147e5f`. Both runs observed two manual executions, the first board in the second execution, five stable Agent and provider-session pairs, a disabled schedule and one final after the second terminal execution. A separate baseline run refused the wrong-owner binding without effects. The native-first pilot used controlled providers. The integrated delivery-before-completion guard and installed providers have separate checks.

For lifecycle qualification, use a separate disposable workflow. From Step 3 revision `c5a11f76e237fd6e868c02f4e1ef090482787d45` onward, include deletion review while the workflow is enabled and has an active execution. Verify the Decision lists affected work, stale state requires fresh approval, and approved cleanup drains that work. Record preview and configuration revisions, demonstrate stale-pins rejection, and verify new activation and deletion Decisions bind to the current state. In the same fixture, inspect and retry an exact failed attempt without creating a new execution or bypassing unknown-outcome protection. Use the command above for the Codex- and Claude-configured scripted Alder variants. At Step 3 revision `b8da02d297e04cfb7f3213e114d10daa469c3f9b`, use the [lifecycle approval fixture](../tests/branches/assistant-lifecycle-approval.test.mjs) for an exact prior Enable approval after restart and deletion refusal while a called execution remains active. Record the original-graph mounted acceptance and checkpoint resume separately.

## Assistant Send, task delivery and native management

After building the test prerequisites on the integrated candidate, run these focused suites in disposable state:

```sh
node --import ./tests/shared/workspace-resolution.mjs --test --test-concurrency=1 \
  tests/branches/assistant-workspace.test.mjs \
  tests/branches/assistant-lifecycle-approval.test.mjs \
  tests/branches/assistant-native-checkpoint.test.mjs \
  tests/branches/assistant-task-storage.test.mjs
```

Record ordinary Send acceptance, assignment receipt, Request admission, visible acknowledgement and result delivery separately. At foreground revision `a526e588cff36848fa0eb6196ce0df649697bd56`, the controlled mounted [foreground fixture](../apps/web/test/assistant-composer-task.browser.mjs) answered the same four short questions idle and while two background workers were active, with zero extra Tasks and zero worker steers. This case exercises overlap with workers. Busy Assistant intake is a separate case in the task-storage suite above. Repeat with constrained capacity and a pending Decision, then after restart and provider rollover. Record the original Communication IDs, corrections at the exact revisions, and fallback on unavailable or malformed interpretation. Keep browser receipt and paint timings separate from native model latency.

For the mounted foreground case, after building the server and web prerequisites:

```sh
node --import ./tests/shared/workspace-resolution.mjs --test \
  --test-name-pattern='Warm Assistant foreground' apps/web/test/assistant-composer-task.browser.mjs
```

At follow-through revision `2f3b40686053f8280893b62bfcd6f618afa19566`, the focused lane covered a native workflow wake, exact result replay after interruption and restart, and review and rework on the current correction revision. Verify in the combined fixture that canonical result publication occurs once after the saved verified result, then read the delivery receipt before considering the watched task complete.

The controlled Alder and follow-through stack at `d7b18c57ec473747175fb7dd24bc5e8521ad6f5a` passed nine focused native checks and mounted Alder at 1440 and 390 pixels. Its task descriptor is byte-identical to the standalone `2f3b4068` descriptor used by the generated reference. The final fixture publishes the verified result after the second exact heartbeat, rereads the delivery and then completes the task. Separate controlled checks preserved 24 result deliveries across restart and loaded exact task links at desktop and narrow widths. These checks cover the named slices with scripted providers. Recheck on the final package and authorized installed providers.

On the Alder fixture stack, after building the server and web prerequisites:

```sh
TEST_WIDTH=1440 node --import ./tests/shared/workspace-resolution.mjs tests/branches/alder-crossing-e1.browser.mjs
TEST_WIDTH=390 node --import ./tests/shared/workspace-resolution.mjs tests/branches/alder-crossing-e1.browser.mjs
PONDEROSA_TEST_CHECKPOINT_DEADLINE_MS=12000 node --import ./tests/shared/workspace-resolution.mjs \
  --test tests/branches/assistant-native-checkpoint.test.mjs
```

At workspace management revision `eb16869af6e6fc117abcfbeff3836d0b64b83e13`, controlled Codex and Claude runs covered registration and Chat rename. The native fixtures covered current grants, exact Run controls, bounded file reads, ordinary Decision relay and reviewed Agent deletion. The independent probes on that revision also found a refused move for a managerless Agent and a stale revision conflict on same-key replay after a committed Task change lost its response. The Gateway follow-ups add managerless moves, atomic Task action receipts, scoped folders and exact artifact lookup. At author revision `9eed140c`, the workspace test file also exercises replay of a committed native dispatch and refusal to claim a matching outside edit. A matching readback alone leaves the action pending.

Independent combined Gateway verification also covered the composed runtime at `66578aa06140c33346b5679e6f31473a9676d8e5` (Project evidence `import_a0a35378a7577451ac002b10f7bcf0e296a21501001a6c6f`). This closes the scoped Gateway check at that pin. Full E3 ordinary Assistant management and E4 native investigation and recovery through ordinary Send remain open. Recheck the cases on the final integrated revision. Installed restricted-mode reference reads on Codex and Claude and the other combined and installed qualification gates above remain open.

## Memory change and retained context

In a disposable Assistant, verify a scoped write, restart recall, version history, one-turn override, forget and an active worker correction. Compare the memory and correction receipts independently. Then submit an ordinary message after changing or forgetting a previously read physical source. The personal continuity lane reproduced a **Context Needs Review** hold before provider submission. Verify the exact message stays queued and the earlier confirmed memory and worker records remain valid. [Context admission](../apps/server/src/context-transition-admission.ts) · [Memory guidance fixture](../tests/memory/tool-guidance.test.mjs)

The focused regression uses an inert Codex transport and a real local Chroma instance with synthetic data. After building the workspace, use a private `TMPDIR` and set `PONDEROSA_TEST_CHROMA_BIN` and `PONDEROSA_TEST_MEMORY_MODEL_DIR` to the supported test assets. Run:

```sh
node --import ./tests/shared/workspace-resolution.mjs --test \
  --test-name-pattern='Assistant ordinary Send after native private memory' \
  tests/context-recovery/durable-memory-transition.test.mjs
node --import ./tests/shared/workspace-resolution.mjs --test \
  --test-name-pattern='Assistant personal continuity uses native scoped memory' \
  tests/memory/tool-guidance.test.mjs
```

At memory revision `75889d66`, the fixture exercises controlled Codex and Claude admission after an eligible update or forget of a disclosed private entry. The original retained session is retired, the fresh input excludes the retired material and earlier passive deliveries covered by the retirement, and the exact human Send is admitted once. The revoked, uncertain and foreign-receipt cases stay held. The undisclosed-source cases return the replacement or omit the forgotten entry. The worker test checks its exact Request, correction injection and current revision, plus the absence of the unrelated private value in worker input. Use these results for controlled qualification. Normal installed provider and cross-account cases require separate evidence.

## Specialist assignment and recovery

The reviewed specialist series `c158aa70` → `67763f6d` → `5be808d3` is composed at `2f716887a4daca4fa8638b8d9fb27f8822536797`, tree `0cfe62ed4e0c187466bac974e4656b006d1276b6`. The controlled author-pin suite at `5be808d3` passed 30 task and checkpoint tests. The composed source includes the reviewed specialist behavior. Its full runtime matrix and installed-provider behavior still need verification. Single-Send intake repair has a separate gate.

| Acceptance case | Reviewed prior evidence | Still needed on the combined or installed candidate |
| --- | --- | --- |
| C1. Sequential reuse | Exact assignment receipts showed one compatible Agent serving independent tasks with fresh native sessions. A proven same-task correction reused its session. | Compare Agent and provider-session counts against the same installed baseline workload. |
| C2. Conflicting or held work | Capacity and assignment tests kept exact recipients separate. A saved worker mismatch after restart held only that task, while eligible work proceeded. Restoring the original worker preserved admission order. | Repeat overlapping ordinary Sends and capture actual waiting state under combined intake. |
| C3. Independent fan-out | V8-shaped fixtures exercised two calculations, capacity one and three, one Join, and a foreground question. | Repeat both scenarios through the installed Assistant and confirm the final verified comparison and reply. |
| C4. Scope and corrections | Browser restrictions, incompatible provider or workspace state, and clean context after unrelated work were exercised. A later correction with exact same-task lineage could resume the clean session. | Verify installed provider changes, access revocation and fresh-context behavior with current grants. |
| C5. Independent review | Exact correction revisions and review/rework receipts survived restart. Review used a separate Agent and current result. | Verify reviewer reuse and builder separation together on the installed multi-project correction scenario, with completion gated on the rereviewed result. |
| C6. Recovery and retirement | Restart recovered the exact saved Agent and Request. Checkpoint fixtures bounded replacements and retirement excluded the idle worker without discarding history. | Exercise each interruption window on the combined candidate. Read back exact canonical receipts, verify late results cannot displace current evidence, and check retirement with retained artifacts. |
| C7. Quiet idle | Controlled sweeps left quiet or waiting tasks alone, and scheduled watch receipts preserved cadence. | Measure idle provider calls and process lifetime on an installed build, and verify persistent Agent identity and configured monitoring cadence. |
| E5. Interrupted follow-through | Native checkpoint, workflow evidence, canonical result and restart-replay lanes cover exact recovery, periodic coalescing and result publication separately. | Combine worker and workflow interruption with notification loss across restart. Verify one final publication after exact evidence, unchanged related work, distinct human requests and an independent question while work recovers. |

After building the exact candidate, start with the [task storage](../tests/branches/assistant-task-storage.test.mjs) and [native checkpoint](../tests/branches/assistant-native-checkpoint.test.mjs) suites. The reviewed checkpoint run used a synthetic 10-second deadline.

```sh
PONDEROSA_TEST_CHECKPOINT_DEADLINE_MS=10000 node --import ./tests/shared/workspace-resolution.mjs \
  --test --test-concurrency=2 tests/branches/assistant-task-storage.test.mjs \
  tests/branches/assistant-native-checkpoint.test.mjs
```
