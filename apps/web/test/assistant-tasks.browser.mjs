import assert from 'node:assert/strict';
import '../../../tests/shared/workspace-resolution.mjs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const {chromium, webkit} = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');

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
  browser = process.env.PONDEROSA_MOUNTED_BROWSER === 'webkit'
    ? await webkit.launch()
    : await chromium.launch({executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome'});

  const page = await browser.newPage({viewport: {width: 1365, height: 800}, serviceWorkers: 'block'});
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const task = {
    id: 'task/id', revision: 1, state: 'waiting', outcome: 'Verify the sample render',
    ownerLabel: 'Josh', projectStatus: 'Independent review running',
    acceptanceCriteria: ['Pacing meets the brief'], progress: 'First render finished',
    waitingOn: 'Review of the sample', nextAction: 'Inspect the exact execution', result: 'Sample rendered',
    evidenceLinks: [
      {label: 'Sample execution', href: '/branches?branch=fixture&tab=executions&execution=sample'},
      {label: 'Unsafe evidence', href: 'javascript:void(0)'},
    ],
  };
  const others = ['completed','completed','paused','waiting','open'].map((state,index) => ({
    ...task, id: 'other-'+index, state, outcome: 'Task '+(index+2)+'\nA short description',
    result: 'A long result with full detail. '.repeat(90), evidenceLinks: [],
  }));
  const environment = {host: 'test-host', workingDirectory: '/home/fixture/very/long/sandbox/path'};
  const actions = [];
  const submissions = [];
  let reads = 0;
  await page.route('**/api/branches/assistant/tasks**', route => {
    const request = route.request();
    assert.equal(request.headers()['x-ponderosa-assistant'], app.agentId);
    if (request.method() === 'GET') {
      reads++;
      if (reads === 1) return route.fulfill({status: 503, json: {error: 'Task service recovering'}});
      return route.fulfill({json: {tasks: [...others, task], environment}});
    }
    if (request.method() === 'POST') {
      submissions.push([new URL(request.url()).pathname, request.postDataJSON()]);
      return route.fulfill({status:202,json:{task:{...task,dispatch:'queued'},otherWorkActive:true}});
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
  const card = dialog.locator('article:has([data-task-disclosure="task/id"])');
  const disclosure = card.getByRole('button', {name: /Verify the sample render/});
  await disclosure.waitFor();
  await card.getByText("Independent review running", {exact:true}).waitFor();
  assert.equal(await card.getByText("Owner", {exact:true}).isVisible(),false);
  assert.equal(await disclosure.getAttribute('aria-expanded'),'false');
  assert.equal(await dialog.getByText('Acceptance criteria', {exact:true}).count(),0);
  const compactRows = await dialog.locator('[data-task-disclosure]').evaluateAll(rows =>
    rows.filter(row => row.getBoundingClientRect().top < row.closest('.MuiDialogContent-root').getBoundingClientRect().bottom).length);
  assert(compactRows >= 4);
  await disclosure.focus();
  await page.keyboard.press('Enter');
  assert.equal(await disclosure.getAttribute('aria-expanded'),'true');
  const completed = dialog.locator('[data-task-disclosure="other-0"]');
  await completed.click();
  assert.equal(await completed.getAttribute('aria-expanded'),'true');
  assert.equal(await disclosure.getAttribute('aria-expanded'),'false');
  await disclosure.click();
  assert.equal(await completed.getAttribute('aria-expanded'),'false');
  await card.getByText(environment.workingDirectory,{exact:true}).waitFor();
  for (const value of ['Owner', task.ownerLabel, 'Waiting', ...task.acceptanceCriteria, task.progress, task.waitingOn, task.nextAction, task.result]) {
    await card.getByText(value, {exact: true}).waitFor();
  }
  const evidence = card.getByRole('link', {name: 'Sample execution'});
  assert.equal(new URL(await evidence.getAttribute('href')).searchParams.get('execution'), 'sample');
  assert.equal(await card.getByRole('link', {name: 'Unsafe evidence'}).count(), 0);

  await dialog.getByRole('textbox',{name:'New assignment'}).fill('Research flights');
  await dialog.getByRole('button',{name:'Add assignment'}).click();
  await dialog.getByRole('status').filter({hasText:'Other work is still running.'}).waitFor();
  assert.equal(submissions[0][0],'/api/branches/assistant/tasks');
  assert.equal(submissions[0][1].text,'Research flights');
  await card.getByRole('button',{name:'Add correction'}).click();
  await dialog.getByRole('textbox',{name:'Task correction'}).fill('Make the workflow faster');
  await dialog.getByRole('button',{name:'Save correction'}).click();
  await dialog.getByRole('status').filter({hasText:'Correction saved to this task.'}).waitFor();
  assert.equal(submissions[1][0],'/api/branches/assistant/tasks/task%2Fid/feedback');
  assert.equal(submissions[1][1].text,'Make the workflow faster');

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
  assert.equal(await card.getByRole('button').count(), 1);
  assert.equal(await disclosure.getAttribute('aria-expanded'),'true');
  assert.deepEqual(actions, ['pause', 'pause', 'resume', 'cancel']);

  await page.reload();
  await opener.click();
  await card.getByText('Cancelled', {exact: true}).waitFor();
  await page.setViewportSize({width:390,height:800});
  assert.equal(await disclosure.getAttribute('aria-expanded'),'false');
  await disclosure.click();
  await card.getByText(task.result,{exact:true}).waitFor();
  await page.goto(origin + app.url);
  await page.getByLabel('Message', {exact: true}).waitFor();
  assert.equal(await opener.count(), 0, 'Task controls appear only in the Assistant chat');
  assert.deepEqual(errors, []);
});
