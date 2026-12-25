# Disposable Playwright for authorized Linux Agent workspaces

Stage the separate runtime from the reviewed Playwright package and matching browser cache during packaging:

```sh
node packaging/agent-playwright/stage.mjs PACKAGE_PREFIX PLAYWRIGHT_CORE_DIRECTORY BROWSER_CACHE
```

The x64 Linux packager stages `playwright-core` 1.63.0 and headless shell revision 1243. Use the frozen Server dependency as the build input. The staged runner resolves its own library and browser. Include the package prefix's `bin` in the existing authorized harness's launch PATH and use its approved Node runtime. Keep the staged files and every executable path component immutable to the Agent. The versioned package manifest pins the library and browser payload bytes. Staging verifies the inputs and copied bytes before emitting the approved manifest. After installation, package qualification needs the signed artifact identity, immutable path ownership and a successful readback:

```sh
node packaging/agent-playwright/stage.mjs --verify PACKAGE_PREFIX
```

The tree digest hashes newline-terminated JSON pairs of relative path and content SHA-256 (or the literal `directory`), traversing directory entries in name order. Only directories and regular files are admitted. A suitable sandbox policy must already permit Chromium's sandbox for the exact installed binary and harness. Manual, saved and hosted browsers are outside this runner.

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

The fictional server binds loopback. Two concurrent tasks upload separate dummy files, count actual POSTs, verify separate cookies, inspect a second page and take screenshots. The fixture then tests cancellation, a task process crash, missing pinned Chromium, a process limit and a fresh launch. The fixture needs the same sandbox support as a real launch. It has no provider credentials and it makes no claims about ordinary Chat/provider execution.

- [Playwright browser compatibility](https://playwright.dev/docs/browsers)
- [Playwright context isolation](https://playwright.dev/docs/browser-contexts)
- [Chromium AppArmor notes](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md)
