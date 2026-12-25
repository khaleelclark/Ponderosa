# Pine Dev hosted browser retirement and rollback

This procedure applies only to Pine Dev. Each candidate and rollback package
must already honor the installed off policy. A stopped browser supervisor, an
absent socket, or a hidden window cannot enforce that policy on an old build.

## Before the maintenance window

1. Record the actual served revision and installed manifest, executable and unit
   locations. Preserve the current package and a separately qualified
   off-compatible fallback. Record the fallback's exact package identity,
   commit, tree, file inventory digest and matching state/schema manifest in
   the qualification and rollback receipts. Historical beta.908 alone does
   not qualify as an off-compatible fallback. Verify both packages with the resolved Dev service
   configuration on isolated empty and populated roots. Record the operator's
   off selection as `PONDEROSA_MANAGED_BROWSER=off` in the installed user
   service configuration outside both immutable release directories. Startup
   diagnostics must report mode `off`, source `environment` and availability
   `disabled`.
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
2. After the owner and cleanup gates pass, record the broker's effective
   `ControlGroup` and explicitly stop `ponderosa-browser-dev.service`.
   Require the unit to be `inactive` with `MainPID=0` and its recorded cgroup
   removed or empty, including descendant cgroups. On cgroup v2, a surviving
   group must report `populated 0` in `cgroup.events`. If custody or process
   termination is uncertain, keep the engine stopped and ingress fenced.
   Retire the broker's autostart links and persistently mask it in user
   configuration. Archive a regular user unit at the mask path before placing
   the mask. Do not remove sockets, profiles, or retained session files to
   obtain a passing result. Recheck inactivity, the empty cgroup, the
   persistent mask and the resolved Dev configuration before candidate start.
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

1. Fence ingress, disable new intake and drain the failed writer. Preserve
   its exact package, current state and durable receipt watermark. Stop that
   writer and its owned workloads. Prove the state lease is free and that no
   writer remains before copying or changing state. If a lease, external
   effect or browser owner cannot be accounted for, keep ingress closed.
2. Inventory every acknowledged write since the checkpoint from the stopped
   failed root and received receipts. Recover the reconciled data in a
   separate root from the verified backup that matches the fallback. Include
   later acknowledged writes only through supported reconciliation with
   exact receipt authority. Preserve holds, approvals and outcome-unknown
   effects. Do not replay uncertain work. If an acknowledged write cannot
   be recovered or explicitly accounted for, hold rollback.
3. With both writers stopped, select the matching fallback executable,
   exact `dev.env` build identity and reconciled state root as one reviewed
   switch. Update `current`, `dev.env` and the effective data-directory
   selection together while stopped. Check the resolved service paths,
   release digests and state/schema manifest before start. Keep the off
   unit configuration and persistent broker mask. An older package that
   cannot honor off is ineligible.
4. Start the recorded fallback drained as the sole writer with ingress
   fenced. Check its actual executable, revision, state identity, effective
   off diagnostic, drained state, zero leases and zero broker contacts.
   Verify readback of held approvals, queues and reconciled writes before
   approving resume. Reopen ingress only after verified leasing and readback.
   If any check fails, leave the fallback drained and hand off the blocker.

## Rehearsal evidence

Run on an isolated host or VM with a private service manager, two exact
off-capable packages, a cold data root and a stopped populated checkpoint.
Exercise both a missing socket and an inert listening stale socket. An
offline unit transaction can verify boot graph and override precedence inputs.
To qualify the boot itself, start the private broker fixture, prove its
owner and cleanup gates, stop it, verify inactivity and its empty cgroup,
then cold boot the off engine through the private manager. Repeat with the
persistent mask in place. Capture effective configuration, engine PID and
executable, process tree, broker starts and socket accepts, and resolved
policy. Require zero broker, direct browser or Xvfb starts and no saved
adoption. Verify the preexisting receipt and hold inventory, then run an
ordinary disposable workflow.

For matched rollback, record the exact fallback artifact and checkpoint
digests. On the upgraded root, accept one synthetic write after the verified
checkpoint, keep a separate exact receipt, then interrupt before reopening
ingress. Use the stopped-writer rollback steps above. Verify the older
executable opens only its matching reconciled root, the acknowledged write
has one explicit disposition, and the old uncertain action, pause, owner
and files remain intact. Count actual replay effects and require zero. Test
separately that a still-populated broker cgroup or an unaccounted write
keeps ingress fenced. A boot-graph pass alone does not qualify any of these
runtime results.

Restoring the managed browser is a separate operator decision. This procedure
does not change Production or any other installation.
