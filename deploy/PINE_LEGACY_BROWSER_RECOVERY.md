# Pine Dev legacy browser custody recovery

This is a one-time offline operation for the existing Pine Dev state root and its three approved version-2 disposable Chat browser checkpoints. It does not modify the server's resume gate or create a runtime termination witness. The independent provenance qualification must cover the original and all supported successor launch paths on the old Pine kernel.

The archived packages, service configuration, local state volume and journal support that placement under the trusted service-account and deployment-record boundary. Historical journals do not record the exact socket peer or inherited environment for every invocation. A contradictory launch, configuration, state-copy, or writer observation stops deployment.

## Before the reboot

1. Record approval of the exact maintenance window, package and full file/symlink manifests, independently reviewed launch qualification, physical state root, historical machine and boot IDs, all three authorized owner and raw-byte bindings, rollback package, and leasing scope. Verify current state, external dependencies and protected Job Radar baseline using the recovery brief. Hold external schedules and both Litmus deliveries. Use the installed backup tool to verify a cold snapshot and restore to an isolated root. Preserve later durable intake in any further backup.
2. Drain and disable public resume access. Stop both writer units and persistently mask `ponderosa-dev.service` and `ponderosa-browser-dev.service` across the reboot. Preserve their original definitions, exact effective environment sources, links, and enablement for rollback. Pine's unit definitions are regular user configuration files, so save and replace them with persistent masks as part of the approved maintenance. A runtime-only mask, active service, or pending manager reload is rejected. Confirm the proxy cannot route an older package around this hold. Verify approved console access and host restoration dependencies before shutting down.
3. With the services still masked, run the following as the Pine service account using the exact packaged runtime and offline entry point. Use the kernel boot ID previously bound by the independent qualification. A freeze after an unexpected reboot is rejected. The qualification path is a private copy of the reviewed evidence. Verify that the full package manifests still match separately from the build-manifest digest argument.

```sh
tool="$bundle/app/server/dist/browser-legacy-recovery-main.js"
runtime="$bundle/runtime/node"
"$runtime" "$tool" freeze --data-dir "$frozen_root" \
  --manifest-sha256 "$manifest_sha256" \
  --qualification "$qualification_file" --qualification-sha256 "$qualification_sha256" \
  --historical-machine-id "$historical_machine_id" --historical-boot-id "$historical_boot_id" \
  --receipt-sha256 "$receipt_one" --receipt-sha256 "$receipt_two" --receipt-sha256 "$receipt_three"
```

Review the private `retained-browser-legacy-cutover/plan.json` against the approved root, volume, state generation, historical boot and three receipt bindings. Record its exact emitted digest in the maintenance evidence outside the target state root. Preserve the frozen root in place. Reboot Pine only in the approved window.

## On the new boot

Keep the writer masks in place. Verify the host, root, installed binaries and qualification again. The tool reads the kernel's boot ID and checks the offline physical-directory lease and the persistent masks in both phases. The host journal must corroborate the current boot and the immediately preceding reviewed boot. The tool accepts the same host and ext4 volume, the original physical root and state generation, the approved plan and exactly matching version-2 bytes and owners.

```sh
"$runtime" "$tool" apply --data-dir "$frozen_root" \
  --manifest-sha256 "$manifest_sha256" \
  --qualification "$qualification_file" --qualification-sha256 "$qualification_sha256" \
  --approved-plan-sha256 "$approved_plan_sha256"
```

The command fsyncs the transition record before atomically moving the full checkpoint directory within the same volume. The audit directory retains the exact original inodes and bytes under `originals/`, the approved plan, and both kernel boot IDs. The command never overwrites the archive. Preserve the audit outside the deployed release tree in the cold backup and in separate private maintenance evidence. A retry during the same post-reboot hold can finish an interrupted transition or return `already-retired`. A different postboot ID, ambiguous directory layout, changed receipt, newer checkpoint, or missing proof stops the operation. Keep the masks in place on any refusal.

## Starting the candidate and rollback

Start a matched app and browser supervisor from the exact pinned bundle using its absolute packaged runtime and entry points. They must share the exact physical state root and absolute Unix broker socket. The browser unit needs `Delegate=yes`, `PONDEROSA_BROWSER_CGROUP_CONTAINMENT=1`, and `KillMode=control-group`. Its effective launch executable is the reviewed local Chrome. Verify those properties and the launched process values before any browser canary. The app needs effective `PONDEROSA_START_DRAINED=1`. Archive its resolved unit and allowlisted process environment, then verify leasing paused through the launcher. An older EnvironmentFile setting of `0` can override the unit's inline value of `1`; enforce the value in the last effective environment source for both candidate and rollback. Restore broker then app under the hold. Keep external integrations suspended and preserve readiness and authority evidence before requesting the approved scoped resume.

If the candidate fails, stop and mask both writer units again. Preserve newer data, pending activations and all retirement evidence. Revert binaries and effective configuration together with startup drained. Never restore an older data snapshot over newer intake. An old app/broker pair can accept explicit resume despite unresolved v3 custody, so keep old-package resume disabled and verify state compatibility separately. An interrupted disposition resumes only with the same approved package and same observed postboot transition; otherwise escalate with leasing paused.

## Isolated qualification

Run the source regression with a synthetic boot transition and an actual native state-directory lease.

```sh
pnpm --filter @ponderosa/server... build
node --import ./tests/shared/workspace-resolution.mjs --test tests/browser/legacy-browser-recovery.test.mjs
```

For production-equivalent qualification, use an isolated Linux VM with systemd user services, one persistent ext4 state disk, test receipts and no external credentials or integration access. Use the exact package and effective unit settings, persistently mask the synthetic units, freeze on the first kernel, reboot the VM, apply on the second kernel and verify archive bytes and fail-closed cases. Then start the candidate drained and verify a queued synthetic activation completes once after explicit resume. Exercise the drained old-package rollback with unchanged custody and post-backup intake. A namespace or a fake boot file does not establish a real kernel transition.
