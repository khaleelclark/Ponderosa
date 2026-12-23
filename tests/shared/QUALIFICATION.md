# Regression qualification

The pull-request workflow validates discovery and runs disjoint Server, Web,
engines, tooling and mounted shards. The inventory is the source of test file
ownership. The plan rejects absent, unregistered, duplicated and unassigned
files. Server files run serially within each shard. A failed file leaves its
receipt and later files still run within the shard budget once cleanup is
verified. The Linux qualification runner compiles a small supervisor with
`cc`. Each file gets its own subreaper, which adopts, stops and reaps even
detached descendants before the runner removes its state. If exit cannot be
verified, the shard fails and retains the affected state directory. Each mounted
registration belongs to one of two partitions for each browser and viewport.
The runner checks that the mounted entry imports every registered source once.

Five whole files move to the manual scale lane. They contain the 1,000-item
Map, historical rewind and migration, real wire ceiling, and 10,000-Agent
portability cases, plus the portable working-files case group that aborted at the historical heap limit. Running whole files preserves their exact tests and avoids
running the same cases in multiple qualification lanes. These files, including
their ordinary cases, are required for release qualification. List the separate scale shards with `--matrix --scale`. Dispatch the
workflow on the reviewed commit or run the same commands on a dedicated
trusted Linux host. Set the repository's `PONDEROSA_SCALE_RUNNER` variable if
the default hosted runner lacks 12 GiB available to Node within its process/cgroup memory boundary or 20 GiB free disk. Reserve actual
memory headroom and avoid other intensive jobs while running this lane. The
wire control's historical peak was about 2.17 GB worker heap and 4.73 GB worker
RSS. The runner sets an 8 GiB parent heap. The wire case records worker heap,
external memory and RSS. Preserve the JSON, TAP byte/hash and worker evidence,
build log, available-memory and disk preflight, and wall time. Historical Map
database observations reached 4.64 GB before the earlier interrupted run ended.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm -r typecheck
node tests/shared/qualify-tests.mjs --matrix
node tests/shared/qualify-tests.mjs server-1 /absolute/new-evidence/server-1
PONDEROSA_TEST_AGENT_PACKAGE_SCALE=1 \
  node tests/shared/qualify-tests.mjs scale-1 /absolute/new-evidence/scale-1
PONDEROSA_MOUNTED_BROWSER=webkit PONDEROSA_MOUNTED_VIEWPORT=phone \
  PONDEROSA_MOUNTED_SHARD=1 PONDEROSA_MOUNTED_EVIDENCE=/absolute/new-evidence/webkit-phone-1 \
  node tests/shared/run-mounted-regressions.mjs
```

Do a clean build from the receipt commit. CI records the actual checked-out
commit/tree, which may be the PR merge commit. For an exact source pin use a
dispatch from that revision or a local clean checkout with isolated outputs.
Record an installer manifest and package digest separately for any installed
qualification. The native release workflow retains the pinned source, runtime,
package manifest and artifact verification. Functional CI never publishes
installers or uses deployment credentials.

Each qualification file uses an owned HOME and temporary root with an explicit environment. Use the opt-in commands in the maintained tests for authorized native provider qualification.

Node receipts include the selected files even if the shard stops, the raw
registration/start/completion stream, original name, source location, duplicate
occurrence, duration, and separate passed, failed, skipped, timed out and
not-executed status. Process failures and undiscovered registrations are
separate from assertion failures. A killed or unloadable file can only report
the registrations Node emitted before termination. Its file-level failure
keeps the shard red. Reconcile historical missing cases by file, exact name
and occurrence against fresh receipts. The 106 original gaps are one case
in `branch-map.test.mjs` and 105 in `historical-checkpoint-rewind.test.mjs`. The scale runner pre-registers these exact names and requires a pass for each, even if Node never emits an event for one.
Mounted results preserve each browser/viewport even when setup fails. Their
provenance records tracked worktree status and reports an exact commit/tree
only for a clean tracked checkout. Dirty source records the base HEAD and the
changed paths.
Chromium uses Chrome and WebKit uses the pinned Playwright build in hosted CI.
Record browser path/version and viewport when using a local override.

## Skips and native qualification

Review every skip in the exact-pin receipt. Node's explicit skip reason is
carried through, with the inventory prerequisite if the test emits only a
boolean. A skip is never a pass. The original 44 Server and 23 tooling skips
include the groups below. Record new or unexplained skips separately and
leave affected release qualification open.

| Scope | Required environment and evidence | Owner |
| --- | --- | --- |
| Real Codex, Claude, coordination, artifact and memory | Use authorized configured harnesses and disposable Chats with the exact opt-ins in the maintained tests. For real memory use the qualified Chroma binary and read-only embedding/reranking model directory. Preserve exact adapter and cleanup receipts. | Provider and memory owners |
| Canonical pre-history state | Build the exact supported predecessor and point `PONDEROSA_UPGRADE_BASE_AGENTS` at its compiled Agents entry. Use disposable populated state and preserve migration, byte integrity and exact rollback receipts. | State owner |
| Windows Job and retained root | Run on actual Windows 11 x64 with the installed exact EXE. Exercise Job teardown, retained directory startup and reopen, install, upgrade and rollback. Windows Server CI is build evidence. | Desktop/package owner |
| macOS code signing, native image and Browser | Use actual arm64 macOS 14+ with permitted application/signing setup and isolated Chrome. Verify exact DMG, permissions, launch and rollback. | Desktop/package and Browser owners |
| Linux systemd and delegated browser cgroup | Use actual supported Ubuntu 24.04 amd64, delegated disposable session and owned Chrome. Gate `PONDEROSA_TEST_SYSTEMD`, `PONDEROSA_TEST_BROWSER_CGROUP`, `PONDEROSA_TEST_RUNTIME_FORM` and native browser desktop opt-ins on their documented prerequisites. Keep all Browser traffic synthetic. | Runtime and Browser owners |
| Native filesystem metadata | Use a filesystem with actual ACL/xattr support and tools. The alternate non-Linux symlink refusal requires a supported host without the Linux/macOS fast path. | State owner |
| Installed PWA and native desktop | Run disposable native browser and installer against the manifest-pinned payload. Emulated viewport coverage is separate from physical iOS/Android touch and actual microphone, playback and permissions. | Desktop/package and Web owners |

Use `tests/README.md` and the test inventory for individual opt-in commands.
No live-provider, native desktop or real-account opt-ins run on pull requests.
An unqualified required environment remains open even when the hosted gate is
green. Keep receipts outside checkout/build state and remove owned temporary
fixtures, browsers and packages after collecting proof.
