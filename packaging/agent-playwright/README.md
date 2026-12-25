# Disposable Playwright for authorized Linux Agent workspaces

Stage the separate runtime from the reviewed Playwright package and matching browser cache during packaging:

```sh
node packaging/agent-playwright/stage.mjs PACKAGE_PREFIX PLAYWRIGHT_CORE_DIRECTORY BROWSER_CACHE
```

The x64 Linux packager stages `playwright-core` 1.63.0 and headless shell revision 1243. Use the frozen Server dependency as the build input. The staged runner resolves its own library and browser. Include the package prefix's `bin` in the existing authorized harness's launch PATH and use its approved Node runtime. Keep the staged files immutable to the Agent. A suitable sandbox policy must already permit Chromium's sandbox for the exact installed binary and harness. Manual, saved and hosted browsers are outside this runner.

From a clean workspace, use `ponderosa-playwright task.mjs` through an existing authorized execution tool. The task exports one async function that receives a fresh Playwright context:

```js
export default async function (context) {
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:8080/');
  await page.screenshot({ path: 'fixture.png' });
}
```

This command takes existing harness authority. It cannot grant execution, filesystem or network permission. Keep actions, uploads and output within the authorization of the task. A restricted harness can use an already-authorized worker where allowed, or report its limitation. A failed command may have already reached an authorized remote endpoint. Check its existing receipt before considering a retry.

Each invocation owns a short private temporary directory, one nonpersistent context and one browser. The existing Linux subreaper bounds subprocess lifetime, including processes detached from the task. Normal completion, task hard crash, deadline and trappable cancellation drain the process tree before removing temporary state. Supervisor failure leaves temporary state with a scoped error. A hard kill of the outer launcher can leave its private directory even though a surviving supervisor drains processes. Whole-service abrupt-loss residue requires a separately qualified workload/recovery contract.

Run the synthetic fixture against a newly staged scratch prefix:

```sh
node packaging/agent-playwright/qualification.mjs PACKAGE_PREFIX
```

The fictional server binds loopback. Two concurrent tasks upload separate dummy files, count actual POSTs, verify separate cookies, inspect a second page and take screenshots. The fixture then tests cancellation, a task process crash, missing pinned Chromium, a process limit and a fresh launch. The fixture needs the same sandbox support as a real launch. It has no provider credentials and it makes no claims about ordinary Chat/provider execution.

- [Playwright browser compatibility](https://playwright.dev/docs/browsers)
- [Playwright context isolation](https://playwright.dev/docs/browser-contexts)
- [Chromium AppArmor notes](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md)
