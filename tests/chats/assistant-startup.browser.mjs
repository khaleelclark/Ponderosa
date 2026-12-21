import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const {fixture}=await import('../shared/fixture.mjs');

const {chromium,webkit}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const candidate=fileURLToPath(new URL('../../apps/web/dist/',import.meta.url));
const baseline=process.env.PONDEROSA_ASSISTANT_BASELINE_WEB;
const samples=Number(process.env.PONDEROSA_ASSISTANT_SAMPLES??5);
const assetDelay=Number(process.env.PONDEROSA_ASSISTANT_ASSET_DELAY_MS??0);
const history='Verified Assistant startup transcript';
const rows=[];
const fixtures=[];
const browsers=[];

async function seeded(webDist) {
  const f=await fixture({webDist});
  fixtures.push(f);
  const assistant=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
  f.plans.set(assistant.agentId,[{run:async session=>{
    const reply=await session.tool('ponderosa_message',{text:history});
    assert(reply.success,reply.text);
  }}]);
  f.ok(await f.api('POST',`/api/branches/engine/agents/${assistant.agentId}/messages`,
    {text:'Seed one prior reply',idempotencyKey:'seed-startup-history',activeRunDelivery:'steer'}));
  await f.settled(assistant.agentId,[], '/api/branches/engine');
  return {origin:await f.listen(),assistant,f};
}

const composer=page=>page.getByLabel('Message',{exact:true});
const transcript=page=>page.getByText(history,{exact:true});
const ready=async page=>{
  await Promise.all([transcript(page).waitFor(),composer(page).waitFor()]);
  assert(await composer(page).isEditable());
};
const home=page=>page.getByRole('button',{name:'Ponderosa Home',exact:true});
const assistantLink=page=>page.locator('a[href^="/assistant"]').first();
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function measure(page, action, name) {
  const start=performance.now(), requests=[];
  const open=new Map();
  const request=r=>{
    const path=new URL(r.url()).pathname;
    if(!path.startsWith('/assistant-assets/'))return;
    const entry={path,start:Math.round(performance.now()-start)};
    requests.push(entry);
    open.set(r,entry);
  };
  const response=r=>{
    const entry=open.get(r.request());
    if(entry)entry.response=Math.round(performance.now()-start);
  };
  page.on('request',request);
  page.on('response',response);
  try {
    await action();
    const [historyMs,composerMs]=await Promise.all([
      transcript(page).waitFor().then(()=>Math.round(performance.now()-start)),
      composer(page).waitFor().then(async()=>{
        assert(await composer(page).isEditable());
        return Math.round(performance.now()-start);
      }),
    ]);
    rows.push({...name,historyMs,composerMs,requests});
    return requests;
  } finally {
    page.off('request',request);
    page.off('response',response);
  }
}

try {
  const sites=new Map();
  if(baseline)sites.set('baseline',await seeded(baseline));
  sites.set('candidate',await seeded(candidate));
  for(const [browserName,engine] of Object.entries({chromium,webkit})) {
    const browser=await engine.launch(browserName==='chromium'
      ?{executablePath:'/usr/bin/google-chrome',args:['--no-sandbox']}
      :{executablePath:process.env.PONDEROSA_WEBKIT_PATH});
    browsers.push(browser);
    for(const [release,{origin}] of sites) {
      for(let trial=1;trial<=samples;trial++) {
        const context=await browser.newContext({viewport:{width:1280,height:800},serviceWorkers:'block'});
        try {
          const page=await context.newPage();
          if(assetDelay)await page.route('**/assistant-assets/**',async route=>{
            await delay(assetDelay);
            return route.continue();
          });
          const fields={browser:browserName,release,trial};
          const cold=await measure(page,()=>page.goto(origin+'/assistant',{waitUntil:'commit'}),{...fields,scenario:'cold'});
          const chunkStarts=cold.filter(item=>item.path.endsWith('.js')).slice(0,3);
          if(release==='candidate'&&assetDelay&&chunkStarts.length>=2)
            assert(chunkStarts[1].start<chunkStarts[0].response,'candidate script downloads overlap');
          await measure(page,()=>page.reload({waitUntil:'commit'}),{...fields,scenario:'reload'});
          await home(page).click();
          await composer(page).waitFor({state:'detached'});
          await measure(page,()=>assistantLink(page).click(),{...fields,scenario:'sidebar'});
        } finally {await context.close();}
      }
    }
    const {origin}=sites.get('candidate');
    const context=await browser.newContext({viewport:{width:1280,height:800},serviceWorkers:'block'});
    try {
      const page=await context.newPage();
      await page.addInitScript(()=>{
        window.assistantEntryScripts=[];
        new MutationObserver(records=>{
          for(const record of records)for(const node of record.addedNodes)
            if(node instanceof HTMLScriptElement&&node.src.includes('/assistant-assets/static/js/')&&!node.src.includes('/async/'))
              window.assistantEntryScripts.push(new URL(node.src).pathname);
        }).observe(document,{subtree:true,childList:true});
      });
      let failed=false, manifests=0;
      await page.route('**/assistant-assets/**', async route=>{
        const path=new URL(route.request().url()).pathname;
        if(path.endsWith('manifest.json'))manifests++;
        if(path.endsWith('.js')&&!failed){failed=true;return route.abort();}
        return route.continue();
      });
      await page.goto(origin+'/assistant');
      await page.getByRole('button',{name:'Retry',exact:true}).click();
      await ready(page);
      assert(failed&&manifests===2,'explicit retry reads a fresh manifest after a missing script');
      const manifest=JSON.parse(await readFile(join(candidate,'assistant-assets/manifest.json'),'utf8'));
      assert.deepEqual(await page.evaluate(()=>window.assistantEntryScripts),manifest.entries.assistant.initial.js,
        'the failed preload executes nothing; retry executes exactly the manifest order');
      await home(page).click();
      await composer(page).waitFor({state:'detached'});
      await assistantLink(page).click();
      await ready(page);
      assert.equal(await page.locator('[data-assistant-root]').count(),1);
      assert.equal(await composer(page).count(),1);
      assert.equal(manifests,2,'successful runtime reused on sidebar return');

      const rapid=await context.newPage();
      let release;
      const unblock=new Promise(resolve=>{release=resolve;});
      let manifestRequested;
      const entered=new Promise(resolve=>{manifestRequested=resolve;});
      await rapid.route('**/assistant-assets/manifest.json',async route=>{
        manifestRequested();
        await unblock;
        await route.continue();
      });
      await rapid.goto(origin+'/assistant',{waitUntil:'domcontentloaded'});
      await entered;
      try {
        await home(rapid).click();
        await rapid.locator('[data-assistant-root]').waitFor({state:'detached'});
        await assistantLink(rapid).click();
      } finally {release();}
      await ready(rapid);
      assert.equal(await composer(rapid).count(),1,'only the current route mounts after a navigation race');

      if(baseline){
        const upgrade=await context.newPage();
        const oldOrigin=sites.get('baseline').origin;
        await upgrade.goto(oldOrigin+'/assistant',{waitUntil:'commit'});
        await ready(upgrade);
        // The old tab keeps its origin and Chat. Switch the served Assistant
        // assets to the next release before revisiting or reloading it.
        await upgrade.route('**/assistant-assets/**',async route=>{
          const path=new URL(route.request().url()).pathname;
          try {
            const file=await readFile(join(candidate,path));
            return await route.fulfill({body:file,contentType:path.endsWith('.json')?'application/json':'text/javascript'});
          } catch (error) {
            if(error.code!=='ENOENT')throw error;
            return route.fulfill({status:404});
          }
        });
        await home(upgrade).click();
        await composer(upgrade).waitFor({state:'detached'});
        await assistantLink(upgrade).click();
        await ready(upgrade);
        assert.equal(await composer(upgrade).count(),1,'older tab retains its initialized runtime across asset upgrade');
        await upgrade.reload({waitUntil:'commit'});
        await ready(upgrade);
      }
      console.log(JSON.stringify({browser:browserName,retry:true,rapidNavigation:true,olderTabUpgrade:Boolean(baseline)}));
    } finally {await context.close();}
  }
} finally {
  for(const browser of browsers)await browser.close();
  for(const f of fixtures)await f.dispose();
  for(const row of rows)console.log(JSON.stringify(row));
}
