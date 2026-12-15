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
