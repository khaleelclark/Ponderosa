# Provider process diagnostics

CLI and persistent JSON-RPC transports retain the latest 8,192 UTF-16 code units of stderr in memory. This bounds diagnostics per process; it is not a complete stderr archive. If the prefix is discarded, the reported tail starts with an explicit `stderr truncated` notice and the exact number of omitted UTF-16 code units. A Unicode surrogate pair crossing the cut is omitted together. Output at or below the boundary is unchanged.

Nonzero process-exit errors expose this notice through the existing error path. Persistent-runtime root-exit details include the same notice so the runtime owner can retain it in failure telemetry. Authored messages, history, stdout records and process lifecycle/fencing are not changed by this diagnostic buffer. Existing secret redaction at presentation/export boundaries still applies; never treat raw provider diagnostics as a secret-safe export.

Controlled coverage: `tests/providers/rpc-boundaries.test.mjs` runs actual local Node fake providers for both transports at and above the retention boundary, checks final cause/omission notices and observed teardown, and checks incremental Unicode-safe accounting. It requires no provider credentials or network.

The shared root-exit contract permits at most 8,320 UTF-16 units: the 8,192-unit tail plus a bounded omission notice. The server validates this bound before redacting diagnostics for persistence; oversized or malformed observations remain invalid. Valid formatted tails preserve exit code, signal and drain metadata.

Persistent Claude streaming sessions also use the shared tail helper, including
root-exit and EOF diagnostics. Their discarded prefix is counted cumulatively
instead of silently slicing each incoming chunk. Regression source lives in the
existing RPC-boundary test file; execution is deferred to the combined run.

## Antigravity sign-in

Ponderosa discovers `agy` on the Engine host, including the Engine user's
`~/.local/bin`. Sign in with `agy login` as the operating-system account that
runs the Engine, then use **Recheck Sign-In** in Workspace Settings. The
diagnostic runs `agy login --status` as the Engine account. If sign-in is
available and the profile passes preflight, it opens and closes an empty ACP
session to discover models without sending a model prompt. Native sign-in,
ACP setup, and managed Run admission are separate observations. Neither
sign-in nor session setup verifies billing or tool policy.

A zero-byte MCP file is accepted as empty. If the check reports a profile
configuration problem, review the host's
`~/.gemini/config/mcp_config.json` and global Antigravity customizations. When
an empty MCP configuration is intended, `{}` is valid JSON. Preserve existing
server settings. Ponderosa leaves the provider profile untouched.

On macOS, Antigravity uses the Engine account's Keychain. On Linux, the Engine
account's D-Bus session must be able to reach its unlocked Secret Service
keyring. An SSH sign-in alone may leave the background service unable to load
the account. On Pine, a new background service process successfully opened ACP
after Antigravity saved the sign-in to the protected login keyring. Cold-boot
unlock has not been qualified. If the keyring starts locked, unlock it as the
Engine account before rechecking. The keyring passphrase stays on the host.

See [Google's Antigravity keyring guidance](https://antigravity.google/docs/cli/troubleshooting/#authorize-keyring-permissions).

## Antigravity managed Chat scope

The enrolled Antigravity 1.6.1 lane on Pine and Saguaro supports human
plain-text Chat with Gemini Hydrogen Medium. The scoped Run broker provides
Chat status and canonical replies. Restart continuation uses completed
Ponderosa turns in a fresh native conversation. A stopped or uncertain
generation cannot supply a recovery checkpoint.

Installed `agy models` probes returned a model inventory. On Pine, the command
returned the same 23 rows even when it reported that account authentication
was unavailable. Dynamic headless discovery needs an account-backed result
and a launch bound to the inspected binary, workspace, and startup
configuration. ACP sign-in diagnostics report their own model choices and
effort settings.

| Capability | Current limit |
| --- | --- |
| File creation and editing | The enrolled lane is read-only. A Pine native fixture exercised workspace Allow, a matching Deny, and an unapproved Ask. Qualifying normal Chat writes requires a provider-only workspace boundary and revocation through observed process drain. Pine's ordinary workspace shares a filesystem with other paths, and its private dedicated-mount probe could not share the mount with a separately confined provider child. Saguaro has no qualified filesystem boundary for its existing Aqua account. |
| Terminal | The tested Antigravity sandbox controls do not establish a fail-closed sandbox-only launch for the enrolled accounts. |
| External MCP, connected plugins, and Computer Use | These require qualified Run-scoped tool and permission bindings. The enrolled broker exposes only Chat status and canonical reply. |
| Branches and subagents | The enrolled runtime admits human Chat. It cannot execute Branch workflow targets or managed Agent-to-Agent work through that lane. Native Antigravity subagents remain outside the qualified tool set. |
| Attachments and voice replies | The enrolled lane accepts plain text. Local dictation can still produce text for the composer. |
