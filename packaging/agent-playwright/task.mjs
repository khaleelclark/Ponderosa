import { tmpdir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { BrowserSelectionError, selectBrowser, systemChrome } from './browser-selection.mjs';

const runtime = fileURLToPath(new URL('.', import.meta.url));
process.env.PLAYWRIGHT_BROWSERS_PATH = fileURLToPath(new URL('./browsers/', import.meta.url));

let browser;
let stage = 'availability';
try {
  const selection = await selectBrowser(runtime);
  const { chromium } = await import('./node_modules/playwright-core/index.mjs');
  stage = 'launch';
  const env = { HOME: tmpdir(), TMPDIR: tmpdir(), PATH: process.env.PATH, LANG: 'C.UTF-8' };
  for (const name of ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  browser = await chromium.launch({ ...selection, headless: true, chromiumSandbox: true, timeout: 10_000, env });
  if (selection.channel && browser.version() !== systemChrome.version) {
    throw new BrowserSelectionError('Launched system Chrome version does not match the approved package pin.');
  }
  const context = await browser.newContext();
  stage = 'task';
  const task = (await import(pathToFileURL(process.argv[2]).href)).default;
  await task(context);
  stage = 'cleanup';
  await context.close();
} catch (error) {
  const explanations = {
    availability: 'Agent Playwright or its pinned headless Chromium is unavailable in this harness.',
    launch: 'Agent Playwright could not launch sandboxed Chromium within this harness.',
    task: 'Agent Playwright task failed. Check the authorized script and fixture inputs.',
    cleanup: 'Agent Playwright could not close its browser context.',
  };
  console.error(error instanceof BrowserSelectionError ? error.message : explanations[stage]);
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
  } catch {
    if (!process.exitCode) console.error('Agent Playwright could not close its browser.');
    process.exitCode = 1;
  }
}
