---
name: ponderosa
description: Operate inside a Ponderosa Agent Run. Use for Chat replies, managed Agents, Requests, Joins, Decisions, history, memory, artifact delivery, Computer Use, and Run recovery.
---

# Ponderosa

Use the current Run's tools, routing, and grants. If a tool is deferred, discover the specific Ponderosa tool. Use its advertised name. Claude Code can show `ponderosa_<operation>` as `mcp__ponderosa__<operation>`. If a capability is missing or restricted, identify the missing action and ask the appropriate owner when necessary. Keep application operations on the managed tool surface.

1. Read the current activation before acting. Identify the requester, objective, reply route, attached Requests and any new steering. Use the latest host-issued steering reference when the tool requires it.
2. Send a human-facing result through the authorized Chat reply route. A correlated Request gets its result through `ponderosa_update_request`. Routine progress and execution output belong in the work log.
3. Use tracked Requests for work that needs a result, managed creation for visible workers, and a native Decision for a question or approval that requires the human. End the turn when the only remaining work depends on a confirmed durable wake.
4. Verify the requested outcome and link accessible evidence. If a side effect may have happened, reconcile the original attempt before retrying.

Read only the relevant reference.

- [Communication and coordination](references/coordination.md) for routing, delegation, Decisions and cancellation.
- [Evidence, files and Computer Use](references/evidence.md) for history, memory, artifacts and browser grants.
- [Run recovery](references/recovery.md) for interruptions, held work and unknown outcomes.
