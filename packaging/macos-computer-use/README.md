# Mac Desktop Computer Use

In **Settings → Computer Use**, enable Computer Use and Mac Desktop control.
Request **Screen Recording** and **Accessibility** if macOS has not already
granted them. This driver uses targeted window capture and Accessibility actions.

Open Desktop with a Mac application bundle ID. For example, use
`com.apple.calculator` or `com.apple.TextEdit`. The helper uses the existing
instance or requests a non-activating launch. It captures the target app's window.
Click uses the target's accessible Press action. Type uses its selected text
attribute. Menu uses an exact menu path, such as File → New. Support depends on
the controls exposed by the target app. Work in another app while the agent
controls the target. The agent needs a fresh view before each action. Close the
session before opening a different target. Stop ends helper control without
quitting your apps.

The installed helper self-test checks window coordinates and private transport
without opening windows or requesting permissions. A graphical acceptance test
should cover Calculator, TextEdit and operator input in a different active app.
