// Built web and server. A disposable loopback runtime with synthetic providers only.
import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { fixture } from '../shared/fixture.mjs';

const { chromium } = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const f = await fixture({webDist: fileURLToPath(new URL('../../apps/web/dist', import.meta.url))});
const status = async () => f.ok(await f.api('GET','/api/branches/assistant')).app;
const original = f.ok(await f.api('POST','/api/branches/assistant',{initialize: true})).app;
const agentPath = id => `/api/branches/engine/agents/${id}`;
const branchSettings = app => '/branches?' + new URLSearchParams({
  branch: app.branchId, tab: 'chats', chat: app.chatId,
  workspace: `/projects/${app.projectId}/agents/${app.agentId}?view=settings`,
});

let browser;
const origin = await f.listen();
try {
  browser = await chromium.launch({channel:'chrome',args:['--no-sandbox']});
  for (const width of [1440,390]) {
    const context = await browser.newContext({viewport:{width,height:845},hasTouch:width<700,isMobile:width<700,serviceWorkers:'block'});
    const page = await context.newPage();
    const writes = [], errors = [];
    let rejectSave = false;
    let holdSave;
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      assert.equal(url.origin,origin,'only fixture traffic');
      if (request.method() !== 'PATCH' || !/\/api\/(?:branches\/engine\/)?agents\/[^/]+$/u.test(url.pathname) || !('role' in request.postDataJSON())) {
        return route.continue();
      }
      writes.push({path:url.pathname,patch:request.postDataJSON()});
      if (rejectSave) {
        rejectSave = false;
        return route.fulfill({status:503,json:{error:'Controlled instructions save unavailable'}});
      }
      if (holdSave) {
        const plan = holdSave;
        holdSave = undefined;
        const response = await route.fetch();
        assert.equal(response.status(),200);
        plan.committed();
        await plan.release;
        return route.fulfill({response});
      }
      return route.continue();
    });
    page.on('pageerror',error=>errors.push(error.message));
    page.setDefaultTimeout(24_000);
    const open = async () => {
      await page.getByRole('button',{name:'Settings',exact:true}).first().click();
      const dialog = page.getByRole('dialog').filter({has:page.locator('#output-app-settings-title')});
      await dialog.waitFor();
      return dialog;
    };
    const instructions = dialog => dialog.getByRole('textbox',{name:'Assistant Instructions',exact:true});
    const save = dialog => dialog.getByRole('button',{name:'Save Instructions',exact:true});
    const savedNotice = page.locator('.MuiSnackbar-root').filter({hasText:'Instructions Saved'});
    const acknowledge = async (message='Instructions Saved') => {
      const notice=page.locator('.MuiSnackbar-root').filter({hasText:message});
      await notice.waitFor();
      assert.equal(await notice.count(),1);
      assert.equal(await page.getByText(message,{exact:true}).count(),1);
      assert.equal(await page.locator('[role=status]').filter({hasText:message}).count(),0);
      await notice.getByRole('button',{name:'Close',exact:true}).click();
      await notice.waitFor({state:'hidden'});
    };
    const settledValue = (value,label) => page.waitForFunction(({value,label})=>
      [...document.querySelectorAll('textarea')].some(node=>node.labels?.[0]?.textContent===label&&node.value===value),{value,label});
    await page.goto(origin+'/assistant');
    const composer = page.getByLabel('Message',{exact:true});
    await composer.fill('Keep the fixture message draft.');
    let dialog = await open();
    await settledValue((await status()).role??'','Assistant Instructions');
    const saved = `Start with Café ${width}.\nUse one line after the greeting.`;
    const raw = '  '+saved.replace('é','e\u0301')+'  ';
    await instructions(dialog).fill('x'.repeat(8001));
    assert.equal(await save(dialog).isDisabled(),true);
    assert.equal(await instructions(dialog).getAttribute('aria-invalid'),'true');
    await instructions(dialog).fill(raw);
    rejectSave = true;
    await save(dialog).click();
    await dialog.getByText('Settings Action Needs Attention',{exact:true}).waitFor();
    assert.equal(await instructions(dialog).inputValue(),raw);
    await save(dialog).click();
    await acknowledge();
    assert.equal((await status()).role,saved);
    assert.equal(await instructions(dialog).inputValue(),saved);
    assert.equal(await save(dialog).isDisabled(),true);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.reload({waitUntil:'domcontentloaded'});
    dialog = await open();
    await settledValue(saved,'Assistant Instructions');

    const regular = await context.newPage();
    await regular.goto(origin+branchSettings(original));
    const role = regular.getByRole('textbox',{name:'Agent Role',exact:true});
    const saveRole = regular.getByRole('button',{name:'Save Agent Role',exact:true});
    await role.waitFor();
    assert.equal(await role.inputValue(),saved);
    const changed = `Regular Role changed on ${width}.`;
    const interim = 'Unsaved instructions survive background readback.';
    await instructions(dialog).fill(interim);
    const refreshed = page.waitForResponse(response=>new URL(response.url()).pathname==='/api/branches/assistant'&&response.request().method()==='GET'&&response.status()===200);
    await role.fill(changed);
    await saveRole.click();
    await regular.waitForFunction(()=>[...document.querySelectorAll('button')].some(button=>button.textContent==='Save Agent Role'&&button.disabled));
    await page.bringToFront();
    await refreshed;
    assert.equal(await instructions(dialog).inputValue(),interim);
    const rejected = page.waitForResponse(response=>new URL(response.url()).pathname===agentPath(original.agentId)&&response.status()===409);
    await save(dialog).click();
    await rejected;
    assert.equal(await instructions(dialog).inputValue(),interim);
    assert.equal((await status()).role,changed);
    const snack = page.locator('.MuiSnackbar-root');
    if (await snack.count()) await snack.getByRole('button',{name:'Close',exact:true}).click();
    await dialog.getByRole('button',{name:'Reload Saved Settings',exact:true}).click();
    await settledValue(changed,'Assistant Instructions');

    await instructions(dialog).fill('Discard only this settings edit.');
    const done=dialog.getByRole('button',{name:'Done',exact:true});
    await done.click();
    let discard = page.getByRole('dialog').filter({hasText:'Unsaved Settings'});
    await discard.getByRole('button',{name:'Keep Editing',exact:true}).click();
    assert.equal(await instructions(dialog).inputValue(),'Discard only this settings edit.');
    await done.click();
    await discard.getByRole('button',{name:'Discard Changes',exact:true}).click();
    await dialog.waitFor({state:'hidden'});
    assert.match(await composer.innerText(),/Keep the fixture message draft/);
    dialog = await open();
    await settledValue(changed,'Assistant Instructions');
    await instructions(dialog).fill('');
    await save(dialog).click();
    await acknowledge();
    assert.equal((await status()).role,undefined);
    await page.reload({waitUntil:'domcontentloaded'});
    dialog = await open();
    await settledValue('','Assistant Instructions');

    // Reverse the race. The regular editor must retain the empty baseline even after a fresh read.
    await regular.reload({waitUntil:'domcontentloaded'});
    await role.waitFor();
    assert.equal(await role.inputValue(),'');
    const olderDraft = 'Unsaved regular Role from the empty baseline.';
    const newerRole = 'More recent Assistant Instructions.\nKeep these on conflict.';
    await role.fill(olderDraft);
    await page.bringToFront();
    await instructions(dialog).fill(newerRole);
    await save(dialog).click();
    await acknowledge();
    assert.equal((await status()).role,newerRole);
    await regular.bringToFront();
    const reloadRole = regular.getByRole('button',{name:'Reload Saved Role',exact:true});
    await reloadRole.waitFor();
    assert.equal(await role.inputValue(),olderDraft);
    const staleWrite = regular.waitForResponse(response=>response.request().method()==='PATCH'&&
      new URL(response.url()).pathname===agentPath(original.agentId));
    await saveRole.click();
    const staleResponse = await staleWrite;
    assert.equal(staleResponse.status(),409);
    assert.deepEqual(staleResponse.request().postDataJSON(),{role:olderDraft,expectedRole:null});
    await regular.getByText('Agent Role Needs Review',{exact:true}).waitFor();
    assert.equal(await role.inputValue(),olderDraft);
    assert.equal(await saveRole.isDisabled(),true);
    assert.equal((await status()).role,newerRole);

    const beforeReview = writes.length;
    await reloadRole.click();
    await regular.waitForFunction(expected=>Array.from(document.querySelectorAll('textarea'))
      .some(node=>node.labels?.[0]?.textContent==='Agent Role'&&node.value===expected),newerRole);
    assert.equal(await saveRole.isDisabled(),true);
    assert.equal(writes.length,beforeReview,'the review must only read');
    const reviewedRole = 'Café reviewed in the regular editor.';
    await role.fill('  '+reviewedRole.replace('é','e\u0301')+'  ');
    const reviewedWrite = regular.waitForResponse(response=>response.request().method()==='PATCH'&&
      new URL(response.url()).pathname===agentPath(original.agentId));
    await saveRole.click();
    const reviewedResponse = await reviewedWrite;
    assert.equal(reviewedResponse.status(),200);
    assert.deepEqual(reviewedResponse.request().postDataJSON(),{role:reviewedRole,expectedRole:newerRole});
    assert.equal((await status()).role,reviewedRole);
    await page.bringToFront();
    await settledValue(reviewedRole,'Assistant Instructions');

    {
      const title=`Fixture Assistant ${width}`;
      const name=dialog.getByRole('textbox',{name:'Name',exact:true});
      await name.fill(title);
      await dialog.getByRole('button',{name:'Save Name',exact:true}).click();
      await acknowledge('Name Saved');
      assert.equal((await status()).title,title);
      const model=dialog.getByRole('region',{name:'Model',exact:true}).getByRole('combobox').nth(1);
      const currentModel=(await status()).model;
      await model.click();
      const choice=page.getByRole('option',{name:'Provider Default',exact:true});
      if(currentModel) await choice.click();
      else await page.getByRole('option').filter({hasNotText:'Provider Default'}).first().click();
      await dialog.getByRole('button',{name:'Save Model',exact:true}).click();
      await acknowledge('Model Saved');
      assert.notEqual((await status()).model??null,currentModel??null);
      const interval=dialog.getByRole('spinbutton',{name:'Check Every (Minutes)'});
      const minutes=Number(await interval.inputValue())+2;
      await interval.fill(String(minutes));
      await dialog.getByRole('button',{name:'Save Schedule',exact:true}).click();
      await acknowledge('Schedule Saved');
      assert.equal((await status()).everyMs,minutes*60_000);
    }

    if (width===390) {
      const nextBranch = f.ok(await f.api('POST','/api/branches',{name:'Replacement fixture',idempotencyKey:randomUUID()}));
      const nextChat = f.ok(await f.api('POST',`/api/branches/${nextBranch.id}/chats`,{label:'Replacement',defaultEngine:'codex'},{'idempotency-key':randomUUID()}));
      const next = f.ok(await f.api('POST',`/api/branches/engine/projects/${nextChat.projectId}/agents`,{
        title:'Replacement speaker',engine:'codex',conversationId:nextChat.id,role:'Replacement standing instructions',
      }));
      const committed = Promise.withResolvers(), release = Promise.withResolvers();
      holdSave = {committed:committed.resolve,release:release.promise};
      try {
        await instructions(dialog).fill('Original Agent only.');
        await save(dialog).click();
        await committed.promise;
        f.ok(await f.api('POST','/api/branches/assistant/speaker',{agentId:next.id,expectedSpeakerId:original.agentId}));
        await settledValue(next.role,'Assistant Instructions');
        assert.equal(await save(dialog).isDisabled(),true,'still waiting on the original write');
      } finally { release.resolve(); }
      await dialog.getByText('Saving…',{exact:true}).waitFor({state:'hidden'});
      assert.equal(await instructions(dialog).inputValue(),next.role);
      assert.equal(await savedNotice.count(),0);
      assert.equal((await f.detail(original.agentId,'/api/branches/engine')).agent.role,'Original Agent only.');
      assert.equal((await status()).role,next.role);
      assert.equal(writes.filter(write=>write.path.endsWith(next.id)).length,0);
    }
    assert.equal(writes.filter(write=>write.path.startsWith('/api/branches/engine/agents/')).length,width===390?9:8);
    assert.deepEqual(errors,[]);
    console.log(`PASS ${width}px: normalized role and regular Role round-trip, failed save, bidirectional conflict with refresh, exact Name/Instructions/Model/Schedule confirmations, discard, persisted clear${width===390?', in-flight speaker rebind':''}`);
    await context.close();
  }
} finally {
  await browser?.close();
  await f.dispose();
}
