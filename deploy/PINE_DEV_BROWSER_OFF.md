# Pine Dev hosted browser retirement and rollback

This procedure applies only to Pine Dev. Each candidate and rollback package
must already honor the installed off policy. A stopped browser supervisor, an
absent socket, or a hidden window cannot enforce that policy on an old build.

## Before the maintenance window

1. Record the actual served revision and installed manifest, executable and unit
   locations. Preserve the current package and a separately qualified
   off-compatible fallback. Verify both packages with the resolved Dev service
   configuration on isolated empty and populated roots. Record the operator's
   off selection as `PONDEROSA_MANAGED_BROWSER=off` in the installed user
   service configuration outside both immutable release directories. Startup
   diagnostics must report mode `off` and source `environment`.
2. Inventory the resolved engine and broker units, every drop-in and environment
   file, wants/requires links, aliases, timers, socket activation, and any
   upgrader that starts or installs the browser unit. Include proxy, Memory,
   scoped Agent limits, and other unrelated requirements so they can be checked
   after the change. Collect only redacted configuration in release evidence.
3. Drain new external work and then the existing engine using the established
   deployment drain. Require zero active browser owners and no unresolved cleanup
   or other restart blockers, including any uncertain action. If custody cannot
   be resolved safely, hold the release and record the exact owner and recovery
   options. Preserve all historical browser state, profiles, checkpoints,
   Decision answers, approvals, receipts and queued work. Leave Radar work and
   configuration in its existing custody. Checkpoint stopped state using the
   supported backup and verify a matched restore before relying on it.
4. Prepare the checked-in engine unit and retained unrelated overrides in a
   private directory. Remove obsolete browser dependencies and socket waits
   from the files that declare them. An empty dependency setting in a later
   systemd drop-in cannot remove a dependency installed by an earlier file or
   a dependency symlink. Remove any executable wrapper that starts the broker.
   Review environment files as well as unit assignments since values from
   environment files take precedence. Remove any later assignment of
   `PONDEROSA_MANAGED_BROWSER` and any `UnsetEnvironment` that removes it.
   Keep the package version and revision files separate from the operator's off choice.

## Apply and verify after explicit approval

1. Stop the drained engine with the ingress gate held. Install the revised
   engine configuration and remove its broker dependencies before stopping
   the browser supervisor. Reload the user manager and inspect resolved units.
   The effective Dev boot graph must have no dependency or ordering edge to the
   broker and the start commands must have no socket wait or implicit broker
   launch. Confirm earlier and later drop-ins and package hooks cannot restore
   them. Check `systemctl --user cat ponderosa-dev.service` and the resolved
   `Requires`, `Wants`, `After`, `BindsTo`, `PartOf`, `ExecStartPre`,
   `ExecStart`, `Environment`, `EnvironmentFiles` and
   `UnsetEnvironment` via `systemctl --user show ponderosa-dev.service`.
   Retain a copy of the superseded definitions in the restricted rollback
   record. Check that unrelated dependencies and workload limits match.
2. After confirming the browser supervisor has no active owner, retire its
   autostart links and persistently mask it in user configuration. A regular
   user unit at the mask path must be archived before placing the mask.
   Do not remove sockets, profiles, or retained session files to obtain a
   passing result. Recheck the persistent mask and resolved Dev configuration
   before starting. The checked-in legacy browser unit remains available as
   evidence and for installations where the operator has kept it enabled.
3. Start the exact off-compatible engine drained. Verify installed revision,
   effective policy value and source, host and ingress readiness, and honest
   custody blockers. Confirm cold boot/autostart has one engine owner and
   creates no broker, direct managed Chrome, Xvfb or saved-session adoption.
   A stale socket must receive no connection attempts. Verify private state
   receipts and retained identities, then exercise ordinary work after
   approved resume and an authorized disposable headless task. Inspect the
   scheduler and process tree, not just the HTTP listener. A deliberate pause
   remains in force until its owner chooses to release it.

## Rollback while keeping off

Use the qualified off-compatible fallback with the same resolved engine
configuration and persistent broker mask. Confirm its package and compatible
state provenance before starting. Preserve the failed state and account for
work acknowledged since the checkpoint. If the package requires the previous
schema, restore the verified matching snapshot into a separate root and
reconcile later writes explicitly. An older package lacking the off policy is
ineligible, even if it appears to start with no socket. When no compatible
fallback is available, keep the instance drained and hand off the blocker.
Never restore the broker dependency, socket wait, or automatic session adoption
as part of rollback. Recheck the actual executable, resolved policy, readiness,
state identity, and zero managed browser starts before reopening ingress.

Restoring the managed browser is a separate operator decision. This procedure
does not change Production or any other installation.
