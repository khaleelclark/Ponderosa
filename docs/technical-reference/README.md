# Ponderosa technical reference

Baseline: Ponderosa PR #125 at commit `4a9ac9334dfef3ea8036f80de1a57918a73167f1`. This is a source baseline. Installed releases, provider accounts and host configuration can offer different behavior.

The provisional Assistant redesign reference uses the composed PR #127 source at `66578aa06140c33346b5679e6f31473a9676d8e5`. The native Branch lifecycle, including enabled-workflow deletion review, uses Step 3 revision `c5a11f76e237fd6e868c02f4e1ef090482787d45`. See the [verification record](../documentation-verification.md) for candidate and provider qualification.

| Reference | Use it to find |
| --- | --- |
| [Architecture and storage](architecture.md) | Process boundaries, provider adapters, canonical state, storage and recovery. |
| [HTTP API and event streams](http-api.md) | Operator routes, internal host tool bridges, product scoping and SSE cursor semantics. |
| [Capability scoping](capabilities.md) | How human settings, ownership, Run fences and browser grants control access. |
| [Runtime behavior](runtime.md) | Runs, Requests, Joins, Decisions, workflow executions, browser, Assistant and notifications. |
| [Provider tool parameters](tool-parameters.md) | Generated names, descriptions and JSON input schemas. |

## Evidence levels

- **Implemented** means the baseline source has an entry point, authorization path and runtime or persistence implementation. Source links are scoped to that baseline.
- **Configuration-dependent** means a host service, platform, provider, speaker designation, resource grant or operator policy controls availability.
- **Upcoming** applies to announced work without a baseline implementation. This reference makes no commitments about future behavior.
- **Unverified here** includes live provider execution, browser handoffs, Gmail and Web Push delivery, packaged installs, populated state upgrades and platform-specific UI behavior. Consult the evidence and its scope before citing qualification. [Release qualification](../current-qualification.md)

## Refresh the generated reference

From the repository root, use the project's Node 24 runtime. The generator imports authoritative TypeScript schemas using Node's built-in type stripping. It needs no dependency install, product build, provider session or Engine data.

```sh
node docs/technical-reference/generate-tool-reference.mjs
node docs/technical-reference/generate-tool-reference.mjs --check
```

After changing tool registration, compare the generator's catalog groups with Run preparation and update them if the membership changed. After changing the schema or changing catalog membership, regenerate and commit the Markdown with the source change. The check compares the stored output byte for byte and exits nonzero on drift. Endpoint validation and feature gates belong in the focused references. [Tool registry](../../apps/server/src/runtime-selection.ts) · [Run tool assembly](../../apps/server/src/routes/agent-run-preparation.ts)

When changing product behavior, update the corresponding reference and link the implementation and any qualification evidence. Review HTTP routes, tool arguments and UI labels at their own entry points.

## Focused verification targets

The baseline contains the following fixtures. Their presence identifies what to run for a change in that area. Record results and environment separately.

| Area | Evidence |
| --- | --- |
| Provider tool surface and runtime policy | [Provider capabilities](../../tests/providers/capabilities.test.mjs) · [Branch runtime capabilities](../../tests/branches/runtime-capabilities.test.mjs) |
| Assistant relay, draft lifecycle and recovery checkpoints | [Workspace actions](../../tests/branches/assistant-workspace.test.mjs) · [Branch authoring](../../tests/branches/assistant-branches.test.mjs) · [Native checkpoints](../../tests/branches/assistant-native-checkpoint.test.mjs) |
| Browser observations and unread state | [Browser observation](../../tests/chats/browser-observation.test.mjs) · [Notification reconciliation](../../tests/agents/notification-reconciliation.test.mjs) |
| State admission and context transitions | [Startup admission](../../tests/installation-release/state-admission-startup.test.mjs) · [Settings transition scheduler](../../tests/context-recovery/settings-transition-scheduler.test.mjs) |
