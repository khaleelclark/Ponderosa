# Mac Desktop Computer Use

In **Settings → Computer Use**, enable Computer Use and Mac Desktop control.
Request **Screen Recording** and **Accessibility** if macOS has not already
granted them. This driver uses targeted window capture and Accessibility actions.

Open Desktop with a Mac application bundle ID. For example, use
`com.apple.calculator` or `com.apple.TextEdit`. The helper uses the existing
instance or requests a non-activating launch. It captures the target app's window.
In the background, Click uses the accessible Press action, Type uses the
selected-text attribute, and Menu uses an exact path such as File → New.
For controls that need standard clicks or text entry, bring the target app
to the foreground. Computer Use sends input to that app's process. Click the
composer before typing. Use Shift+Return to insert a line break in composers
that support it and Return to submit when authorized. Inspect the resulting
frame to verify the action. Close the session before opening a different target.
Stop ends helper control without quitting your apps.

The installed helper self-test checks window coordinates and private transport
without opening windows or requesting permissions. A graphical acceptance test
should cover Calculator, TextEdit and operator input in a different active app.

## Installed candidate acceptance

On the physical QA Mac, build the exact integrated PR candidate with
`pnpm install --frozen-lockfile`, `pnpm beta:bundle`, and `pnpm beta:package`.
Check the DMG digest and verify the app and nested Desktop helper signatures
with `codesign --verify --strict --deep`. Verify the installed app's
`PonderosaBuildCommit` in its Info.plist and the commit in the packaged
`build-manifest.json`. Run the installed Desktop helper with `--self-test`.
Update only the designated QA installation. Run the test from the signed-in
Mac desktop with the existing Computer Use, Screen Recording, and Accessibility
grants. Record the commit, tree, package SHA-256, installed commit, and macOS
build. Keep the viewer open throughout the input checks.

1. **Calculator.** Open the exact foreground Calculator window. On successive
   fresh frames click 2, +, 3, and =. Save the last frame with 5 and record each
   completed click method. Confirm the displayed cursor tracks accepted clicks.
2. **TextEdit.** Create two distinguishable disposable documents, leave the
   intended one in front, and open it under Desktop. Use the exact File → New
   menu path, then inspect the new blank editor. A transition may invalidate the
   first capture. Inspect again without repeating the menu action. Confirm the
   same session, changed frame revision, and a cleared old cursor. Click the
   blank editor and inspect before typing a unique marker. Read back the exact
   value in the new editor and independently verify that the old documents
   received zero input. If exercising a modal sheet, verify that old parent
   coordinates are refused and that inputs stay on the sheet.
3. **Safari.** Serve `tests/computer-use/fixtures/desktop-input.html` from a
   disposable loopback fixture on the Mac and open Safari to that page. Click
   Plain input and inspect before entering a unique marker. Verify the exact
   value and the input events via the fixture, with Message and Airport still
   blank. Repeat with a changed focus or visible overlay between observation and
   input. Confirm the refusal and zero events in the wrong field.
4. **Control and ambiguous delivery.** Move focus to another app with a harmless
   editor open, then submit the old frame's action once. Check refusal and zero
   input in either editor. Regain control through the normal viewer flow and
   inspect again. Separately, drop one response after the single real fixture
   input reaches the installed QA Engine, using an intercept in the disposable
   test client. Count requests, inspect the exact field before considering a
   repeat, and verify the marker occurs once. Exercise viewer Stop and confirm
   the helper exits without quitting the target application. Record refusal
   before dispatch, effects that require reconciliation, and confirmed effects.
5. **Pine.** On a private Linux run from the corresponding candidate, run the
   mounted viewer fixture with the controlled provider and verify operator
   takeover, desktop and touch frames, and Stop. Record both installed package
   revisions separately from source-fixture results.

A successor window must be the uniquely new, focused window in the authorized
app after an action, with capture identity and local-input checks. A fresh frame
is required before acting in it. An editable control must expose the value and
selection needed for exact readback. If the effect cannot be read back, inspect
and reconcile it before considering another input.

The [shared Mac acceptance runbook](shared-acceptance.md) covers the installed
Chrome and Safari matrix, persona isolation, foreground ownership and takeover.
