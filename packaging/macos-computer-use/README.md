# Packaged macOS Computer Use Editor

The DMG build compiles and signs a native arm64 helper targeting macOS 14.
It lives at `Ponderosa Engine.app/Contents/Helpers/Ponderosa Computer Use Editor.app`
with bundle ID `app.ponderosa.computer-use.editor`. The installer qualifier
checks the copied bundle signature, bundle ID, and deterministic self-test.
Production signing and notarization use the existing Engine DMG workflow.
Keep the same Developer ID team and bundle ID across upgrades. An ad-hoc
rebuild can require the operator to grant Screen Recording again.

The helper requires a graphical login. In Computer Use settings, enable
Computer Use and choose **Allow Mac Editor in Foreground**. If Screen Recording
access is missing, choose **Open macOS Permission Prompt** and grant access
to Ponderosa Engine on the Mac that runs it. Use **Check Permission** to verify the change. Agent Runs never prompt.

The Engine runs `--preflight` from its own launch context to check the graphical
session and capture permission without opening a window. Only the operator's
permission action runs the installed helper with `--request-screen-recording`
in the same launch context so macOS applies the grant to the Engine.

## Engine transport

Spawn `Contents/MacOS/ponderosa-computer-use-editor --serve` inside the helper
bundle with private inherited stdin and stdout and a verified child identity.
The helper opens no listener. Requests are newline-terminated JSON with
strictly ascending nonnegative integer IDs and a maximum line size of 8 KiB.
The Engine must bound response lines to accommodate base64 of a 4 MiB PNG plus
JSON overhead and observe child exit on teardown.

- Startup emits `{event:"ready",width:640,height:360,revision:0,mode:"foreground"}`
  after capturing its exact owned window. A refused startup sends
  `{event:"unavailable",code}` where initialization can still speak JSON.
- `{id,op:"frame"}` returns `{id,ok:true,revision,png}`. Use that revision
  once with `{id,op:"input",revision,input}`. An input sends
  `{id,ok:true,revision}` or `{id,ok:false,code}`. Treat a lost reply as uncertain.
- Local events delivered to the Editor emit `{event:"localInput",revision}`
  and invalidate previously observed frames. Input yields while a local event
  is pending or recent or the Editor is no longer the active key window.
- Close with `{id,op:"close"}`. The helper hides its window, sends
  `{id,ok:true}`, then exits. Native window close sends `{event:"closed"}`.
  EOF, invalid framing, and transport timeout close the helper.

Capture binds the WindowServer and ScreenCaptureKit window ID and owner PID.
Each edit targets the owned NSTextView on AppKit’s event loop. Supported
agent operations are bounded plain text and the small navigation/editing key
allowlist. Pointer input, general shortcuts, the clipboard and Browser are
outside this helper. It registers no global event monitor and posts no system
input. Physical priority is scoped to local events in the owned Editor.

Run the bundled executable with `--self-test` for target and revision checks.
A packaged GUI acceptance run needs the installed Engine's Screen Recording grant.
Use a disposable document and capture verify before and after text input. Have
an operator click in the Editor, observe the local event, reject the old
revision and close the process. Also verify missing permission, user closure,
EOF and an attempted Browser launch through Engine admission.
