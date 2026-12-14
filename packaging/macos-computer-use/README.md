# Mac Desktop Computer Use

The installed arm64 macOS Engine includes a signed helper for the signed-in desktop
on macOS 14 and later. It captures active displays with ScreenCaptureKit and sends
mouse and keyboard events with Core Graphics. The helper has no window of its own.

In **Settings → Computer Use**, enable **Allow Computer Use** and **Allow Mac
Desktop Control**. Use **Request macOS Permission** to request each missing
permission. macOS lists them in **System Settings → Privacy & Security**.

- **Screen Recording** lets an authorized Run see the desktop.
- **Accessibility** lets it send mouse and keyboard input.
- **Input Monitoring** lets Ponderosa pause desktop input when you use the Mac.

The request and capture run in the installed Engine launch context. Check
permission again after making a change. Follow any restart instructions from macOS.

Ask an authorized agent to use **Computer Use → Desktop** to operate a Mac app.
For example, ask it to open Calculator, enter `17 + 25`, and verify 42 on
screen. The viewer can show the real desktop. **Stop Desktop** ends control
for that Run. Turning off **Allow Mac Desktop Control** revokes desktop access
and closes the active Mac Desktop session.

The helper accepts bounded requests over its Engine-owned pipes and exits on
parent loss. Physical keyboard and pointer events invalidate the current frame.
The engine keeps the seat reserved until it observes helper exit. Use a fresh
session after a display layout change or after unlocking the Mac. Protected
keyboard input may require the operator. Plain text uses Unicode events.
Keyboard shortcuts use the Mac ANSI virtual key positions.

Installer verification runs the helper's deterministic self-test without
requesting permission, capturing screens, or sending input. Graphical
qualification requires a signed-in Mac, real permissions on the installed app,
and a Run that operates real apps. Check display placement on an extended
desktop, physical input priority, and Stop during an active session.
