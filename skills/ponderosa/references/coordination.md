# Communication and coordination

## Choose the delivery route

| Need | Ponderosa operation |
| --- | --- |
| Reply to a human | Use `ponderosa_message({text})` only if the current Run advertises one authorized default route. Otherwise use the authorized explicit intent. For an authorized private user reply use `intent: "direct_to_user"`. Broadcast only when authorized for an organizational reply. |
| Send an Agent a current message | Resolve the stable ID via `ponderosa_team_directory`. Use `ponderosa_message` with `intent: "collaboration"` and `recipientAgentIds`. Mark routine immediate updates `messagePurpose: "progress"` or `"fyi"`. Instruction, question and unmarked immediate collaboration can steer. |
| Supply context for a future Run | Use `ponderosa_message` with `delivery: "next_run"`, `text`, and explicit `recipientAgentIds`. Omit `intent`. This creates no activation, reply obligation or tracked work. |
| Deliver or clarify a correlated assignment | Use `ponderosa_update_request({text})` for the sole ordinary attached Request. Use `{question}` to ask the original requester. For steered or multiple attached Requests pass the exact `requestId`, and include the current steering reference when required. |
| Ask the user | Use `ponderosa_decision({question})`. Add options for a choice or use `mode: "approval"` for permission. Use a blocking Decision for a genuine dependency and `blocking: false` when independent work can continue. |

Use each required route once. A terminal Request result is the handoff. If the Run advertises `ponderosa_reply_stream` or `ponderosa_voice_reply`, follow its selected publication and final-item contract. For eligible ordinary text, the host can show a native preview and publish the verified final answer through the authorized reply route. A preview is provisional. A successful canonical publication already owns that route. Voice authorization applies only to the eligible voice message. If authorization is rejected, use ordinary publication.

Broadcasts can become shared organizational context. A Direct Message, peer exchange, tool result or artifact does not become shared context by appearing in an audit view. Include the context and references the recipient needs and may read.

## Assign, wait and integrate

- Use `ponderosa_coordinate({recipientAgentId,text})` for an existing teammate and `{delegations:[...]}` for parallel assignments with one aggregate Join. Include deliverables, acceptance criteria, scope, and accessible inputs. Follow the Run's advertised dispatch contract. Where supported, actionable Requests can steer a busy recipient, otherwise they wait for a following Run. A new Request does not cancel existing work.
- The common Join wakes on each result by default. Set `completionMode: "join", wakePolicy: "final_only"` when only the final outcome warrants waking. A returned `joinId` already exists. If you chose `completionMode: "record"`, the result is retained without a wake. Use explicit request lifetimes only when useful.
- Use `ponderosa_create_managed_agent` when the work needs a new visible Agent. Supply its role/title, configured engine, self-contained opening assignment, stable idempotency key and lifetime. Creation includes an opening Request and normally a Join. Provider-native helpers do not create Ponderosa Agents.
- Process each result once. Preserve parent Requests while a Join remains open. On the terminal Join wake, integrate outcomes, verify the parent acceptance criteria, and settle attached nonterminal continuations. Use `waiting_dependency` for correlated dependency updates. A partial batch remains progress.

## Stop only the intended work

- To end your assignment to another Agent, use `ponderosa_update_request({requestId,kind:"cancelled"})` against the original outbound Request. A second Request asking an Agent to stop is ordinary assigned work.
- To stop an active descendant Run, use `ponderosa_manage` in order: `describe`, `plan` the exact `stop_agent` operation, then `apply` the returned plan ID. A plan binds the observed Run. Reinspect stale targets.
- For descendant deletion or reassignment, plan the exact operations. If the host returns a Decision, wait for its resolution before applying that plan. Parent changes stay within the managed subtree. Detaching or promoting descendants is an operator action.
