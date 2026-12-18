# Linux Computer Use Browser provisioning

The Debian package stages a fixed system broker, socket unit, sandbox root, relay and dedicated service account. The offline Editor remains available through its existing path. Browser is an administrator opt-in and needs systemd 257 or later with private PID and network namespaces, Xvfb and stock Google Chrome at `/opt/google/chrome/chrome`. Ubuntu's unprivileged Bubblewrap and systemd user manager could not establish the required Chromium sandbox on the tested Pine host.

Ubuntu 24.04 (Noble) ships systemd 255. Browser refuses an open request there before allocating a seat or touching a profile. Use the offline Editor on Noble or run Browser on a supported systemd host. The broker checks the running system manager because upgrading the installed binaries alone can leave an older manager running. The worker also checks that its PID namespace differs from the broker's and that procfs exposes its local PID before starting the display or Chromium.

The administrator provisions these inputs.

- Create root-owned `/etc/ponderosa/linux-browser.json` with the four keys below. The Engine user is one non-root numeric UID. Give that user access through the `ponderosa-browser-client` group. The broker independently checks the connection's kernel peer UID.
- Approve the Engine's saved browser profile UUID with hyphens removed. A broker-owned parent under `/var/lib/ponderosa-linux-browser` holds each private profile. This profile keeps its own login state across Computer Use Runs. Its Chrome data is separate from the Browser panel's profile directory. Both paths respect the saved browser access grant and use the same Engine lease. Renderer and relay run as the separate `ponderosa-browser` account.
- Configure exact HTTPS host and IPv4 pairs and include all public Engine and host ingress addresses in `blockedAddresses`. The relay also excludes local interface addresses and special-use IPv4 space. It connects to the numeric pin without DNS fallback. If a host shares a pin with blocked ingress, exclude the pin. Plain HTTP, IPv6 and general Internet access are outside this configuration.
- Enable `ponderosa-linux-browser.socket` after the above inputs are provisioned. Package installation stages and registers the components. Activation remains an administrator action.

```json
{
  "engineUid": 1000,
  "profiles": ["replacewithapprovedopaqueprofilekey"],
  "destinations": [{"hostname": "approved.example", "address": "PROVISIONED_PUBLIC_IPV4"}],
  "blockedAddresses": ["ENGINE_PUBLIC_IPV4"]
}
```

The Linux client exports `linuxBrowserBrokerAvailable()` and `startLinuxBrokeredBrowser({ profileId, signal })`. The latter returns the existing `ComputerUseDesktop` contract. Engine integration selects the profile below its own authorization, binds the signal to the exact Run, and awaits `close()` before releasing its ownership. The root-facing protocol accepts an approved profile ID and bounded typed desktop operations. It accepts no supplied executable, filesystem path, network rule, environment variable or systemd property. An Engine restart does not revive its old socket lease. A replacement seat requires confirmed cleanup.

An installation without the required broker, site pins or provisioned profile refuses Browser. The AppImage path continues to support the offline Editor.
