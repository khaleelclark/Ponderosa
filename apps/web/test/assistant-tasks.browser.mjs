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

  const page = await browser.newPage({viewport: {width: Number(process.env.TEST_WIDTH ?? 1365), height: 800}, serviceWorkers: 'block'});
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
  const phases = ['delivered','capacity','review','decision','running','saved','result_ready'];
  const phaseLabels = ['Complete','Waiting for capacity','In independent review','Needs your decision',
    'In progress','Saved','Result ready for follow-up'];
  const phaseSamples = phases.map((phase,index) => ({...task,id:'phase-'+phase,
    state:phase==='delivered'?'completed':'open',outcome:'Status sample '+index,phase}));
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
      return route.fulfill({json: {tasks: [...others, task, ...phaseSamples], environment}});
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
  for (const [index,phase] of phases.entries()) {
    assert.equal(await dialog.locator(`[data-task-disclosure="phase-${phase}"]`).getByText(phaseLabels[index],{exact:true}).count(),1);
  }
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

  assert.equal(await dialog.getByRole('textbox').count(),0);
  assert.equal(await page.getByLabel('Message',{exact:true}).count(),1);
  assert.equal(await dialog.getByRole('button',{name:'Add assignment'}).count(),0);
  const taskLink = await card.getByRole('link',{name:'Link to task'}).getAttribute('href');
  await page.goto(origin + '/assistant' + taskLink);
  await card.getByText(task.result,{exact:true}).waitFor();
  await card.getByRole('button',{name:'Add correction'}).click();
  await dialog.getByRole('textbox',{name:'Task correction'}).fill('Make the workflow faster');
  await dialog.getByRole('button',{name:'Save correction'}).click();
  await dialog.getByRole('status').filter({hasText:'Correction saved to this task.'}).waitFor();
  assert.equal(submissions[0][0],'/api/branches/assistant/tasks/task%2Fid/feedback');
  assert.equal(submissions[0][1].text,'Make the workflow faster');

  await card.getByRole('button', {name: 'Pause'}).click();
  await dialog.getByRole('alert').filter({hasText: 'The task just changed'}).waitFor();
  assert.deepEqual(actions, ['pause']);
  await card.getByText('Waiting', {exact: true}).waitFor();
  await card.getByRole('button', {name: 'Pause'}).click();
  await card.getByText('Paused', {exact: true}).waitFor();
  await card.getByRole('button', {name: 'Resume'}).click();
  await card.getByText('Saved', {exact: true}).waitFor();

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
  await card.getByText('Cancelled', {exact: true}).waitFor();
  assert.equal(await disclosure.getAttribute('aria-expanded'),'true');
  await page.setViewportSize({width:390,height:800});
  await card.getByText(task.result,{exact:true}).waitFor();
  await page.goto(origin + app.url);
  await page.getByLabel('Message', {exact: true}).waitFor();
  assert.equal(await opener.count(), 0, 'Task controls appear only in the Assistant chat');
  assert.deepEqual(errors, []);
});

test('Assistant task links reopen the exact owned task past the recent list', {timeout: 60_000}, async t => {
  const {AgentStore} = await import('../../../packages/agents/dist/index.js');
  const {fixture} = await import('../../../tests/shared/fixture.mjs');
  let store;
  const server = await fixture({webDist: fileURLToPath(new URL('../dist',import.meta.url)),
    storeFactory: directory => (store = new AgentStore(directory))});
  let browser;
  t.after(async () => { await browser?.close(); await server.dispose(); });
  const {app} = server.ok(await server.api('POST','/api/branches/assistant',{initialize:true}));
  const foreignChat = await server.createChat('Foreign task Chat');
  const foreignAgent = await server.createIdleAgent(foreignChat,'Foreign task Agent');
  const seed = store.sqlite.prepare(`INSERT INTO assistant_tasks
    (id,project_id,conversation_id,agent_id,communication_id,authored_json,details_json,state,revision,created_at,updated_at)
    VALUES (?,?,?,?,?, '{}',?,'completed',1,?,?)`);
  const add = (id, scope, date) => seed.run(id,scope.projectId,scope.chatId,scope.agentId,'source-'+id,JSON.stringify({
    outcome: 'Outcome for '+id, acceptanceCriteria:['Exact sample'], links:[], result:'Result for '+id, resultRevision:0,
  }),date,date);
  add('exact-older-task',app,'2026-01-01T00:00:00.000Z');
  for (let index=0; index<100; index++) add('newer-'+index,app,'2026-02-01T00:00:00.000Z');
  add('foreign-task',{projectId:foreignChat.projectId,chatId:foreignChat.id,agentId:foreignAgent.id},'2026-02-01T00:00:00.000Z');
  const headers = {'x-ponderosa-assistant':app.agentId};
  const {tasks} = server.ok(await server.api('GET','/api/branches/assistant/tasks',undefined,headers));
  assert.equal(tasks.length,100);
  assert(!tasks.some(task => task.id === 'exact-older-task'));
  assert.equal((await server.api('GET','/api/branches/assistant/tasks?taskId=foreign-task',undefined,
    {'x-ponderosa-assistant':foreignAgent.id})).status,409);

  const origin = await server.listen();
  browser = process.env.PONDEROSA_MOUNTED_BROWSER === 'webkit' ? await webkit.launch()
    : await chromium.launch({executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome'});
  const page = await browser.newPage({viewport:{width:Number(process.env.TEST_WIDTH ?? 1365),height:800},serviceWorkers:'block'});
  page.setDefaultTimeout(8000);
  const dialog = page.getByRole('dialog',{name:'Assistant tasks'});
  await page.goto(origin+'/assistant#assistant-task=exact-older-task');
  await dialog.getByText('Result for exact-older-task',{exact:true}).waitFor();
  assert.equal(await dialog.getByRole('button',{name:/Outcome for exact-older-task/}).getAttribute('aria-expanded'),'true');
  await page.reload();
  await dialog.getByText('Result for exact-older-task',{exact:true}).waitFor();
  for (const id of ['foreign-task','missing-task']) {
    await page.evaluate(id => { window.location.hash = 'assistant-task='+id; }, id);
    await dialog.getByText('Assistant task unavailable.',{exact:true}).waitFor();
    assert.equal(await dialog.getByText('Outcome for '+id,{exact:true}).count(),0);
    assert.equal(await dialog.locator('[data-task-disclosure][aria-expanded="true"]').count(),0);
  }
  await page.evaluate(() => { window.location.hash = 'assistant-task=exact-older-task'; });
  await dialog.getByText('Result for exact-older-task',{exact:true}).waitFor();
});
