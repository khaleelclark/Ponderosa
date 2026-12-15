import assert from 'node:assert/strict';
import '../../../tests/shared/workspace-resolution.mjs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const {chromium} = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');

test('Assistant displays canonical task details and submits explicit follow-through controls', {timeout: 60_000}, async t => {
  const {fixture} = await import('../../../tests/shared/fixture.mjs');
  const server = await fixture({webDist: fileURLToPath(new URL('../dist', import.meta.url))});
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.dispose();
  });
  const app = server.ok(await server.api('POST', '/api/branches/assistant', {initialize: true})).app;
  const origin = await server.listen();
  browser = await chromium.launch({executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome'});

  const page = await browser.newPage({viewport: {width: 1365, height: 800}, serviceWorkers: 'block'});
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const task = {
    id: 'task/id', revision: 1, state: 'waiting', outcome: 'Verify the sample render',
    acceptanceCriteria: ['Pacing meets the brief'], progress: 'First render finished',
    waitingOn: 'Review of the sample', nextAction: 'Inspect the exact execution', result: 'Sample rendered',
    evidenceLinks: [
      {label: 'Sample execution', href: '/branches?branch=fixture&tab=executions&execution=sample'},
      {label: 'Unsafe evidence', href: 'javascript:void(0)'},
    ],
  };
  const actions = [];
  let reads = 0;
  await page.route('**/api/branches/assistant/tasks**', route => {
    const request = route.request();
    assert.equal(request.headers()['x-ponderosa-assistant'], app.agentId);
    if (request.method() === 'GET') {
      reads++;
      if (reads === 1) return route.fulfill({status: 503, json: {error: 'Task service recovering'}});
      return route.fulfill({json: {tasks: [task]}});
    }
    assert.equal(request.method(), 'PATCH');
    assert.equal(new URL(request.url()).pathname, '/api/branches/assistant/tasks/task%2Fid');
    const {action, revision} = request.postDataJSON();
    assert.equal(revision, task.revision);
    actions.push(action);
    if (actions.length === 1) return route.fulfill({status: 409, json: {error: 'The task just changed'}});
    task.revision++;
    task.state = {pause: 'paused', resume: 'open', cancel: 'cancelled'}[action];
    return route.fulfill({json: {task}});
  });

  await page.goto(origin + '/assistant');
  await page.getByLabel('Message', {exact: true}).waitFor();
  const opener = page.getByRole('button', {name: 'Assistant tasks'});
  assert.equal(reads, 0, 'The chat does not fetch tasks until the user opens them');
  await opener.click();
  const dialog = page.getByRole('dialog', {name: 'Assistant tasks'});
  await dialog.getByRole('alert').filter({hasText: 'Task service recovering'}).waitFor();
  await dialog.getByRole('button', {name: 'Retry'}).click();
  const card = dialog.getByRole('article', {name: task.outcome});
  for (const value of ['Waiting', ...task.acceptanceCriteria, task.progress, task.waitingOn, task.nextAction, task.result]) {
    await card.getByText(value, {exact: true}).waitFor();
  }
  const evidence = card.getByRole('link', {name: 'Sample execution'});
  assert.equal(new URL(await evidence.getAttribute('href')).searchParams.get('execution'), 'sample');
  assert.equal(await card.getByRole('link', {name: 'Unsafe evidence'}).count(), 0);

  await card.getByRole('button', {name: 'Pause'}).click();
  await dialog.getByRole('alert').filter({hasText: 'The task just changed'}).waitFor();
  assert.deepEqual(actions, ['pause']);
  await card.getByText('Waiting', {exact: true}).waitFor();
  await card.getByRole('button', {name: 'Pause'}).click();
  await card.getByText('Paused', {exact: true}).waitFor();
  await card.getByRole('button', {name: 'Resume'}).click();
  await card.getByText('Open', {exact: true}).waitFor();

  await card.getByRole('button', {name: 'Cancel task'}).click();
  const confirmation = page.getByRole('dialog', {name: 'Cancel this task?'});
  await confirmation.getByRole('button', {name: 'Keep task'}).click();
  assert.deepEqual(actions, ['pause', 'pause', 'resume']);
  await card.getByRole('button', {name: 'Cancel task'}).click();
  await confirmation.getByRole('button', {name: 'Cancel task'}).click();
  await card.getByText('Cancelled', {exact: true}).waitFor();
  assert.equal(await card.getByRole('button').count(), 0);
  assert.deepEqual(actions, ['pause', 'pause', 'resume', 'cancel']);

  await page.reload();
  await opener.click();
  await card.getByText('Cancelled', {exact: true}).waitFor();
  await page.goto(origin + app.url);
  await page.getByLabel('Message', {exact: true}).waitFor();
  assert.equal(await opener.count(), 0, 'Task controls appear only in the Assistant chat');
  assert.deepEqual(errors, []);
});
