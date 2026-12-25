import { access, constants } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const browsers = fileURLToPath(new URL('./browsers/', import.meta.url));
process.env.PLAYWRIGHT_BROWSERS_PATH = browsers;

const deadline = setTimeout(() => {
  console.error('Agent Playwright reached its task deadline.');
  process.exit(124);
}, 60_000);
let browser;
let stage = 'availability';
try {
  const { chromium } = await import('./node_modules/playwright-core/index.mjs');
  const executablePath = join(browsers,
    'chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell');
  await access(executablePath, constants.X_OK);
  stage = 'launch';
  const env = { HOME: tmpdir(), TMPDIR: tmpdir(), PATH: process.env.PATH, LANG: 'C.UTF-8' };
  for (const name of ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath, timeout: 10_000, env });
  const context = await browser.newContext();
  stage = 'task';
  const task = (await import(pathToFileURL(process.argv[2]).href)).default;
  await task(context);
  stage = 'cleanup';
  await context.close();
} catch {
  const explanations = {
    availability: 'Agent Playwright or its pinned headless Chromium is unavailable in this harness.',
    launch: 'Agent Playwright could not launch sandboxed Chromium within this harness.',
    task: 'Agent Playwright task failed. Check the authorized script and fixture inputs.',
    cleanup: 'Agent Playwright could not close its browser context.',
  };
  console.error(explanations[stage]);
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
  } catch {
    if (!process.exitCode) console.error('Agent Playwright could not close its browser.');
    process.exitCode = 1;
  }
  // A task can return while its own timers or children still keep Node alive.
  deadline.unref();
}
