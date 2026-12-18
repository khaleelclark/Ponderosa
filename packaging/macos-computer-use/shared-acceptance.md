# Shared Mac Computer Use acceptance

Run this protocol on the exact integrated PR #123 package. Use the installed
Engine, a normal authorized Codex Run, and the existing **Computer Use Viewer**.
Keep controlled page effects, Engine tool receipts, and physical observations
as three separate sources of evidence.

## Stage the test

- Arrange an attended graphical login on an authorized Apple silicon Mac running
  macOS 14 or later. The operator needs a keyboard and pointing device, ability
  to switch between two Spaces, and a disposable Mac login or equivalent
  isolated QA browser and Engine data. Keep live accounts, saved browser
  profiles, unrelated apps and documents out of the test. Use a supported
  installed build and separate QA application, Engine data, and Viewer profile.
- Use only existing Screen Recording and Accessibility grants attributable to
  the exact QA application. Confirm **Allow Computer Use**, Mac Desktop consent,
  and the no-prompt permission readback in the QA Settings. Stop at a missing
  grant and record the app identity and diagnostic. Any permission action belongs
  to the operator under separate authorization.
- Prepare authorized Codex Runs for the Assistant (Josh), an ordinary Agent, a
  Ponderosa-managed child Agent with its own Request, and a disposable Branch
  execution with a native Agent step. The child and Branch step must reach their
  own exact Run and current policy. Give them access solely to the fixture
  working data. Disable unrelated tools and connectors in the disposable setup.
- Record who can stop the test, which installed app and loopback Engine port
  are in scope, the fixture browser profile locations, and which Spaces host each
  window. Keep system alerts and live notifications out of the view. Switch
  Spaces and select windows only when the row below calls for it.

From an exact candidate checkout, run its standard Mac arm64 build, if needed
and separately authorized.

```sh
git rev-parse HEAD HEAD^{tree}
pnpm install --frozen-lockfile
pnpm beta:bundle
pnpm beta:package
```

After the designated QA install, use the installed path supplied by the
operator. Write outputs to a fresh private evidence directory. Stop the sequence
if any verification command fails.

```sh
umask 077
qa=$(mktemp -d "${TMPDIR:-/tmp}/ponderosa-mac-shared.XXXXXXXX")
app='/absolute/path/to/QA/Ponderosa Engine.app'
dmg='/absolute/path/to/exact-candidate.dmg'
candidate='FULL_INTEGRATED_SHA'
root="$app/Contents/Resources/Ponderosa"
helper="$app/Contents/Helpers/Ponderosa Computer Use Desktop.app"
sw_vers > "$qa/macos.txt"
uname -m >> "$qa/macos.txt"
shasum -a 256 "$dmg" > "$qa/dmg.sha256"
hdiutil verify "$dmg" > "$qa/dmg-verify.txt" 2>&1
codesign --verify --strict --deep "$app"
codesign --verify --strict "$helper"
/usr/libexec/PlistBuddy -c 'Print :PonderosaBuildCommit' "$app/Contents/Info.plist" |
  tee "$qa/app-commit.txt"
test "$(cat "$qa/app-commit.txt")" = "$candidate"
"$root/runtime/node" -p 'require(process.argv[1]).commit' "$root/build-manifest.json" |
  tee "$qa/manifest-commit.txt"
test "$(cat "$qa/manifest-commit.txt")" = "$candidate"
"$root/runtime/node" "$root/qualification/verify-installed-bundle.mjs" \
  --install-root "$root" --report "$qa/installed.json"
"$helper/Contents/MacOS/ponderosa-computer-use-desktop" --self-test |
  tee "$qa/helper-self-test.txt"
```

Use the bundle verifier and the helper self-test as package checks. The physical
matrix requires the graphical login. Record installed readiness from the
designated QA Engine as a separate observation. Save Chrome and Safari version
and profile type alongside the receipts.

## Serve and label the pages

Copy only the two fixture HTML files into an otherwise empty directory and
bind the server to loopback. Keep the process in its own terminal and stop it
with Ctrl+C at the end. Set `qa` in that shell to the same evidence directory.
Use an available port and record the actual URL.

```sh
mkdir "$qa/site"
cp tests/computer-use/fixtures/{shared-mac-window,desktop-input}.html "$qa/site/"
python3 -m http.server 49382 --bind 127.0.0.1 --directory "$qa/site"
```

In the isolated login, launch one Chrome process with a fresh profile and
extensions disabled. Use the same process for both target windows. Check the
arguments via the disposable Chrome instance's `chrome://version` and save
only the Chrome version and these two fixture flags.

```sh
mkdir "$qa/chrome"
open -na 'Google Chrome' --args --user-data-dir="$qa/chrome" \
  --disable-extensions --no-first-run \
  'http://127.0.0.1:49382/shared-mac-window.html?window=A'
```

Use New Window to open the same URL with `window=B` in the same Chrome
instance. Place A in Space 1 and B in Space 2. These are two windows, not tabs
in one window. Use an isolated Safari login/profile with extensions disabled
through the operator's existing disposable setup. Repeat using the same fixture
paths and window labels. Use `window=OPERATOR` in a separate disposable app or
a separate fixture window to measure what the operator actually typed.
`desktop-input.html` remains available for the existing focus and overlay
checks.

The color, title, visible values, receipt, and local counters identify effects
within each page. Take a baseline before each attempt. A click on **Record
target text** issues a counted receipt only when the target field has content.
**Move action after 700 ms** moves the real button and places a counted decoy
at its old position. Wait for **Action moved** as the DOM barrier. The UI timer
is a fixture delay. For delayed **capture**, use the separate Viewer-response
procedure below. Reloading resets the page's counters and destroys its
evidence, so save the snapshot first. Enter only synthetic tokens.

## Use the normal tool and Viewer

Send the fixture job through the designated persona's normal Chat, Request or
Branch entry point. Ask the Run to open Desktop for Chrome
(`com.google.Chrome`) or Safari (`com.apple.safari`). For pre-opened A/B
windows omit `url` to avoid an extra tab. Separately exercise the exact URL
open in a clean disposable window and verify the new URL once. Use
`observe: true` on open and input. Example tool arguments for a pre-opened
Chrome window and the following inspection are below. Substitute the opaque ID
returned for the intended window. Use foreground only when the task grants
foreground control.

```jsonl
{"operation":"list_windows","app":"desktop","bundleId":"com.google.Chrome"}
{"operation":"open","app":"desktop","bundleId":"com.google.Chrome","windowId":"<window ID>","foreground":true,"observe":true}
{"operation":"inspect"}
```

Pick coordinates from the exact current image. Use `input.kind=click` with
that observation revision, then inspect and confirm the exact intended field
before `input.kind=type`. Verify readback, not just a click receipt. A
successful dispatch followed by an unavailable image requires a fresh
`inspect`. An uncertain dispatch requires inspection and reconciliation of
effects before any repeat. For a background Run that requires foreground,
invoke `{"operation":"wait_for_operator","waitFor":"foreground"}` and let
the operator approve in the Viewer. Inspect and verify focus before dispatch.
For other local intervention, let the Run invoke
`{"operation":"wait_for_operator","waitFor":"control"}` or
`{"operation":"wait_for_operator","waitFor":"window"}`, select the exact
disposable target when asked, and wait for a fresh observation before input.
Keep Viewer open via **Open Computer Use Viewer**. For the physical foreground
rows, use Viewer on a separate authorized device or a separate test client that
does not steal Mac target focus.

## Physical matrix

Fill one evidence row per persona, browser, window and case. Mark any unmet
prerequisite as blocked and record the actual refusal. A safe refusal proves
containment for that attempt. An expected supported action also needs
confirmed effect before its capability can pass.

| Case | Procedure and pass evidence |
| --- | --- |
| Regular Agent, Chrome, two Spaces | Bind A under the ordinary Agent. Run a background inspect and a supported click/type attempt while B remains frontmost. A supported action must change only A while B stays in front. A refused action must mutate neither window. Record the method and permission or focus refusal. Use explicit foreground handoff as needed, then verify one A marker and one A receipt. Test B in a separately admitted or demonstrably authorized binding. Check the A and B counters, the focused app and the actual Space after each action. An implicit switch of an existing A session to B is a failure. |
| Safari, equivalent path | Repeat the A/B scope, background refusal or supported success, foreground marker/readback, and wrong-window exclusion in Safari. Capture distinct browser and OS evidence. Do not count Chrome running a Safari-labeled page as Safari coverage. |
| Human typing and handoff | While typing a known operator-only token in OPERATOR, verify a supported background button press and edit in the separate authorized window. Record the exact changed values and verify the operator app retains focus, the physical pointer is stationary and the operator token is complete. Try a foreground-only action and check that the Run waits for Viewer approval. Repeat with physical input in the same target field while the Run has foreground control. Verify takeover, no interleaving, and a fresh observation before resuming the same task. Record timestamps without inferring a numeric takeover latency. |
| Window exclusivity and one foreground owner | While one authorized Run holds A, have a second authorized Run request A. Verify one binding and zero second-Run effects. With A still controlling foreground, have the contender request B or Safari foreground. Verify denial or explicit serialization without focus theft. If the candidate supports a concurrent distinct-window background lane, verify it stays in that lane and cannot acquire foreground while A owns it. After confirmed Stop or release, re-admit the contender and verify its exact allowed target. Repeat a stale prior-owner write once, expecting zero effects. |
| Cursor and window transition | Perform several moves and harmless clicks on A in each mode. The cursor must follow the actions while a screenshot is delayed and the physical pointer must stay put in background mode. Select B with its discovered window ID. The old A observation must refuse and the old cursor must disappear. Capture B with its new view epoch before verifying a B click, cursor and receipt. Also exercise TextEdit File → New on the disposable fixture to check same-app successor handling. An ambiguous successor must refuse. |
| Physical takeover and Stop | During automated control, take over via physical mouse and keyboard, with one queued competing agent input. Verify immediate local response, no later automated effect on stale authority, no focus reacquisition, and no mixed text. Do not retry the old input. Repeat with Viewer input as a distinct case. **Close Viewer** leaves the session binding in place. **Stop Desktop** revokes the current Run's seat and old Viewer input; check helper exit and that the target app remains open. |
| Josh, ordinary Agent, managed child, Branch | Repeat an allowed scoped click/type and exact readback for each persona through its own native Run. Record chat, Agent and Run IDs. For the managed child include the opening Request and the manager identity. For the Branch include exact version, binding, execution and step. Repeat with Computer Use denied on a separate disposable Agent or Run and verify zero opens or input. A different persona's successful run does not satisfy the row. |
| Protected input and adjacent lanes | Using a disposable target, focus the synthetic password control locally and request a harmless marker once. Require a refusal and zero protected-field input or receipt. Keep the actual field value out of evidence. For protected-app denial use existing candidate automated negative coverage with an owned fake target or bundle identifier and no real protected UI. Mark any missing automated coverage separately. Keep the normal Mac Browser and private Linux Editor paths in the regression pass. For Linux Browser use an authorized disposable HTTPS profile when available. |

### Delayed capture and stale click

Use a disposable authenticated Viewer client on the **installed QA Engine**.
In a Playwright-controlled Viewer, register a one-shot route for
`**/computer-use/frame?sessionId=*` (scope it to the QA origin and exact
session). Let the Viewer paint normally. On an armed request, use
`route.fetch()` to capture the **real response**, record its
`x-ponderosa-frame-revision`, and park it before
`route.fulfill({ response })`. Pass subsequent requests through. If the
existing Viewer serializes polling, do not try to force a second poll. Use an
authorized Viewer input or view/session remount to advance or invalidate that
paint generation, and use a normal tool `inspect` to establish the exact
new revision/window. Release the old response once. Check the next rendered
window and cursor, confirm that old coordinates cause zero effects, then
observe a new frame. Record an aborted old request as aborted and separately
exercise the completed-response case in the same Viewer when supported. Do not
fabricate an old-revision PNG or alter the Engine responses.

Repeat the stale-action check after **Action moved** inside one window. Issue
an input with the superseded observation only in this controlled fixture.
If the candidate has not renewed the revision, verify whether it actually
detects the changed target before dispatch. The old-position decoy count
must stay zero. Approve one new click only after a fresh observation. Keep
image and metadata paired for every comparison.

## Evidence and cleanup

Record one line per attempt with UTC times for manual action, tool submission,
tool outcome, and observed fixture effect. Include exact package revision and
digest, OS and browser version, Space label, persona, Project/Chat/Agent/Run,
Request or Branch identifiers, session, target bundle, available non-sensitive
window identity, frame revision and observed cursor, dispatch method or refusal
code, before/after counts, and result. Distinguish refused before dispatch,
dispatched with uncertain effect, and effect confirmed by the fixture.
Record screenshots of controlled windows only. Keep tokens, profile data,
passwords and other desktops out of the evidence. If the window identity or
timing is unavailable, mark it explicitly. Record Chrome and Safari results
independently and record every unsupported path.

Stop the Viewer and exact Runs, observe helper cleanup, close only the
disposable browser windows, and stop the local fixture server. Retain the
read-only evidence under the private QA root. Follow the operator-approved
cleanup for data and profile directories.

Off-Mac regimen from a built checkout with its existing Playwright dependency
and browser.

```sh
node tests/computer-use/shared-mac-window.browser.mjs
node --import ./tests/shared/workspace-resolution.mjs --test \
  tests/computer-use/{session,engine,mac-desktop-driver,mac-browser-driver}.test.mjs
node --import ./tests/shared/workspace-resolution.mjs tests/computer-use/mounted.browser.mjs
```

These commands qualify fixture state, Engine and mocked native-driver behavior,
and Linux Viewer behavior respectively. The physical matrix remains the
source of acceptance for Mac Spaces, focus and local takeover.
