# Disposable Playwright for authorized Linux Agent workspaces

Choose one browser at staging time on Linux x64:

```sh
node packaging/agent-playwright/stage.mjs PACKAGE_PREFIX PLAYWRIGHT_CORE_DIRECTORY --bundled BROWSER_CACHE
node packaging/agent-playwright/stage.mjs PACKAGE_PREFIX PLAYWRIGHT_CORE_DIRECTORY --system CHROME_DEB
node packaging/agent-playwright/stage.mjs --verify PACKAGE_PREFIX
```

Both modes use the frozen Server Playwright Core 1.63.0. Bundled mode copies and verifies Chromium headless shell revision 1243. System mode selects Google Chrome Stable at `/opt/google/chrome/chrome`. It verifies the root-owned path, installed package version, browser version and exact executable digest. It copies no browser payload. The versioned manifest records the selection. Include it in the signed package inventory, install the Agent runtime on an Agent-immutable path, and run readback on the destination host.

The approved system pin is Chrome 159.0.8154.112 from `google-chrome-stable` 159.0.8154.112-1 amd64. The packager must authenticate the archive and install it outside the Agent namespace. Stage on that destination host using the authenticated DEB. Staging checks its pinned SHA-256, installed package version, live executable digest and browser version. It records the device and inode of the executable and each parent. Read back with `--verify` and bind the exact launcher, Node, runtime and manifest to the trusted package inventory before exposing the package to Agents. A server installed under root-owned ancestors uses its existing preflight before advertising the launcher on PATH. The two supported layouts are a normal protected host installation and an ordinary Codex namespace exposing that installation on its unshadowed read-only root view. Any distinct mount on a protected path is refused in that namespace.

The launch check compares the staged browser path identities, confirms protected launcher, evidence and Node paths, checks installed package version and executable digest, and checks the reported browser version before importing the task. The overflow owner is only an additional check on the read-only view and stamped path identities. A Chrome or package update must be coordinated by the trusted host packager while Agents are stopped, with a fresh stage and readback. The pathname is used through exec to preserve the approved Chromium admission path. The trust boundary includes the installed OS and its administrator. It assumes the administrator does not replace or remount trusted paths while work is running. Browser admission under the actual harness is a separate qualification gate. Bundled-mode staging and the separately staged bundled fixture still use the frozen browser.

The bundled tree digest hashes newline-terminated JSON pairs of relative path and content SHA-256 (or the literal `directory`), traversing directory entries in name order. Only directories and regular files are admitted. Both modes use disposable browser state. System mode does not attach to existing Chrome sessions or read an operator profile.

From a clean workspace, use `ponderosa-playwright task.mjs` through an existing authorized execution tool. The task exports one async function that receives a fresh Playwright context:

```js
export default async function (context) {
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:8080/');
  await page.screenshot({ path: 'fixture.png' });
}
```

This command takes existing harness authority. It cannot grant execution, filesystem or network permission. Keep actions, uploads and output within the authorization of the task. A restricted harness can use an already-authorized worker where allowed, or report its limitation. A failed command may have already reached an authorized remote endpoint. Check its existing receipt before considering a retry.

Each invocation owns a short private temporary directory, one nonpersistent context and one browser. The existing Linux subreaper bounds subprocess lifetime, including processes detached from the task. Normal completion, task hard crash, deadline and trappable cancellation drain the process tree before removing temporary state. A monotonic deadline runs in the native supervisor, including while task JavaScript is synchronously stalled. Supervisor failure leaves temporary state with a scoped custody error. A signal loss of the supervisor returns 125. A confirmed worker signal exit returns 126 with the original worker status in the diagnostic. The native supervisor also removes its owned profile after the outer launcher dies, provided the supervisor itself survives and verifies process exit. A missing or replaced profile path reports unresolved custody. Simultaneous loss of the supervisor or machine still requires a separately qualified workload and recovery contract.

Run the synthetic fixture against a newly staged scratch prefix:

```sh
node packaging/agent-playwright/qualification.mjs PACKAGE_PREFIX
```

For the browser-independent supervisor fixture, run:

```sh
node packaging/agent-playwright/supervisor-qualification.mjs \
  PACKAGE_PREFIX/lib/ponderosa-agent-playwright/run.sh \
  PACKAGE_PREFIX/lib/ponderosa-agent-playwright/supervisor
```

The synthetic worker uses a detached Node child and checks normal exit, TERM, SIGKILL of the outer launcher, a worker crash, supervisor loss, a synchronous stall and preservation of a replacement directory. Run this fixture under the stock qualification subreaper so the fixture can reap its own intentionally orphaned synthetic processes. A packaged run takes about 60 seconds for the stall deadline.

The fictional server binds loopback. Two concurrent tasks upload separate dummy files, count actual POSTs, verify separate cookies, inspect a second page and take screenshots. The fixture checks cancellation, a task process crash, missing bundled Chromium, a process limit and a fresh launch. For system mode it also rejects a changed selection and checks Chromium's namespace and Seccomp-BPF sandbox status. The fixture needs the same sandbox support as a real launch. It has no provider credentials and it makes no claims about ordinary Chat/provider execution.

- [Playwright browser compatibility](https://playwright.dev/docs/browsers)
- [Playwright context isolation](https://playwright.dev/docs/browser-contexts)
- [Chromium AppArmor notes](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md)
