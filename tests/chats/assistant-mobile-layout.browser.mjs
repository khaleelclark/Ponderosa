import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
const {fixture,until}=await import('../shared/fixture.mjs');
const {AgentStore}=await import('../../packages/agents/dist/index.js');

const {chromium,webkit}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
let store;
const f=await fixture({webDist:fileURLToPath(new URL('../../apps/web/dist/',import.meta.url)),
  storeFactory: directory => (store=new AgentStore(directory)),
});
const measured=[];
try {
  const assistant=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
  f.plans.set(assistant.agentId,[{run:async (session,input)=>{
    const [communicationEventId]=JSON.parse(input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1]);
    let result=await session.tool('ponderosa_assistant_task',{operation:'create',assignment:{
      communicationEventId,outcome:'Layout sample task',acceptanceCriteria:['Inspect the browser panel'],
    }});
    assert(result.success,result.text);
    const {task}=JSON.parse(result.text);
    result=await session.tool('ponderosa_assistant_task',{operation:'update',taskId:task.id,revision:task.revision,
      patch:{state:'waiting',waitingOn:'Synthetic review is pending'}});
    assert(result.success,result.text);
    const response=await session.tool('ponderosa_message',{text:'Layout fixture\n\n'+Array.from({length:35},(_,i)=>'Paragraph '+i).join('\n\n')});
    assert(response.success,response.text);
  }}]);
  f.ok(await f.api('POST',`/api/branches/engine/agents/${assistant.agentId}/messages`,{text:'Start layout fixture',idempotencyKey:'fixture-layout',activeRunDelivery:'steer'}));
  await f.settled(assistant.agentId,[], '/api/branches/engine');
  const origin=await f.listen();
  for(const [name,engine] of Object.entries({chromium,webkit})){
    const browser=await engine.launch(name==='chromium'?{executablePath:'/usr/bin/google-chrome',args:['--no-sandbox']}:{executablePath:process.env.PONDEROSA_WEBKIT_PATH});
    try {
      for(const width of [320,393,1280]){
        const context=await browser.newContext({viewport:{width,height:780},hasTouch:width<600,timezoneId:width===320?'America/New_York':'Europe/London',serviceWorkers:'block'});
        try {
          const page=await context.newPage();
          const errors=[];page.on('pageerror',error=>errors.push(error.message));
          const failReceipts=process.env.PONDEROSA_TEST_RECEIPT_FAILURE==='1';
          const receiptAttempts=new Map();
          const concurrentReceipts=new Map();
          let receiptOverlap=false,receiptFailures=0;
          if(failReceipts) await page.route('**/message-delivery-receipts',async route=>{
            const key=new URL(route.request().url()).pathname+route.request().postData();
            const attempts=receiptAttempts.get(key)??[];
            attempts.push(Date.now());
            receiptAttempts.set(key,attempts);
            concurrentReceipts.set(key,(concurrentReceipts.get(key)??0)+1);
            receiptOverlap ||= concurrentReceipts.get(key)>1;
            try {
              if(attempts.length<=2) {
                receiptFailures++;
                await new Promise(resolve=>setTimeout(resolve,200));
                await route.fulfill({status:503,json:{error:'Controlled receipt refresh failure'}});
              } else await route.fulfill({response:await route.fetch()});
            } finally {
              concurrentReceipts.set(key,concurrentReceipts.get(key)-1);
            }
          });
          const browserSession={id:'fixture-browser',status:'ready',profileMode:'disposable',controlOwner:'agent',
            controlEpoch:1,agentId:assistant.agentId,runId:'fixture-browser-run',activePageId:'fixture-tab',
            pages:[{id:'fixture-tab',title:'Fixture tab',url:'https://fixture.invalid/',closable:true}],
            startedAt:new Date().toISOString(),capabilities:{multiPage:true}};
          let takeovers=0;
          await page.route('**/api/**/browser-sessions?*',route=>route.fulfill({json:[browserSession]}));
          await page.route('**/runs/fixture-browser-run/browser**',route=>{
            const pathname=new URL(route.request().url()).pathname;
            if(pathname.endsWith('/control')){
              browserSession.controlOwner=route.request().postDataJSON().owner;
              browserSession.controlEpoch++;
              takeovers++;
            }
            if(pathname.endsWith('/frame-stream')||pathname.endsWith('/frame'))return route.fulfill({status:503});
            return route.fulfill({json:browserSession});
          });
          // Keep the transport open and its heartbeats intact, while dropping
          // projection events for the send to exercise a silent delivery gap.
          const loseEvents=process.env.PONDEROSA_TEST_SSE_LOSS==='1';
          if(loseEvents) await page.addInitScript(()=>{
            const listen=EventSource.prototype.addEventListener;
            window.__droppedEvents=0;
            EventSource.prototype.addEventListener=function(type,handler,options){
              if(type!=='message') return listen.call(this,type,handler,options);
              return listen.call(this,type,event=>{
                if(window.__dropEvents && new URL(this.url).pathname.startsWith('/api/branches/engine/')){
                  window.__droppedEvents++;
                  return;
                }
                handler.call(this,event);
              },options);
            };
          });
          await page.goto(origin+'/assistant');
          const editor=page.getByLabel('Message',{exact:true});
          const shell=page.locator('[data-composer-input-shell]');
          const region=page.locator('.chat-scroll-region');
          await page.getByText('Paragraph 34',{exact:true}).waitFor();
          await until(async()=>f.ok(await f.api('GET','/api/branches/assistant')).timeZone==='America/New_York','device zone persisted');
          await editor.fill('');
          const empty=(await shell.boundingBox()).height;
          await editor.fill('x');
          await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
          assert(Math.abs((await shell.boundingBox()).height-empty)<=2,`${name} ${width} single character stays on one row`);
          await editor.fill('wrapped text '.repeat(60));
          await page.waitForFunction(height=>document.querySelector('[data-composer-input-shell]').clientHeight>height+20,empty);
          await editor.fill('');
          if(width<600){
            await region.evaluate(element=>{
              const touch=(type,y)=>{const event=new Event(type);Object.defineProperty(event,'touches',{value:[{clientY:y}]});element.dispatchEvent(event);};
              touch('touchstart',100);touch('touchmove',170);
              element.scrollTop-=240;
              element.dispatchEvent(new Event('scroll'));
              element.dataset.beforeResize=element.scrollTop;
            });
            await editor.fill('pasted line\npasted line\npasted line');
            await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
            const delta=await region.evaluate(element=>Math.abs(element.scrollTop-Number(element.dataset.beforeResize)));
            assert(delta<=2,`${name} ${width} viewport resize during touch moved ${delta}px`);
            await region.dispatchEvent('touchend');
            await page.getByRole('button',{name:'Scroll to latest'}).click();
            await page.waitForFunction(()=>{const el=document.querySelector('.chat-scroll-region');return el.scrollHeight-el.clientHeight-el.scrollTop<2;});
          }
          const tasksButton=page.getByRole('button',{name:'Assistant tasks',exact:true});
          await tasksButton.click();
          const tasks=page.getByRole('dialog',{name:'Assistant tasks'});
          const taskRow=tasks.getByRole('button',{name:/Layout sample task/});
          assert.equal(await taskRow.getAttribute('aria-expanded'),'false');
          await taskRow.click();
          await tasks.getByText('Inspect the browser panel',{exact:true}).waitFor();
          await tasks.getByText('Synthetic review is pending',{exact:true}).waitFor();
          await page.keyboard.press('Escape');
          await page.getByRole('button',{name:/Open .* Activity/}).click();
          const activity=page.getByRole('dialog',{name:'Activity'});
          await activity.getByText('Layout sample task',{exact:true}).waitFor();
          await activity.getByText('Synthetic review is pending',{exact:true}).waitFor();
          await activity.getByRole('button',{name:'Close Activity'}).click();
          await editor.fill('Draft preserved across Browser');
          // Let the composer resize settle before recording reading intent.
          await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
          await region.evaluate(element=>{
            element.dispatchEvent(new WheelEvent('wheel',{deltaY:-180}));
            element.scrollTop-=180;
            element.dispatchEvent(new Event('scroll'));
          });
          const latest=page.getByRole('button',{name:'Scroll to latest'});
          await latest.waitFor();
          const beforeBrowser=await region.evaluate(element=>element.scrollTop);
          await page.getByRole('button',{name:'Open Browser',exact:true}).click();
          const back=page.getByRole('button',{name:'Back to Assistant chat'});
          await back.waitFor();
          assert.equal(await back.count(),1);
          await page.getByRole('tab',{name:'Fixture tab'}).waitFor();
          await page.getByRole('button',{name:/[Ff]ollow/}).click();
          assert.equal(takeovers,0,'Follow does not submit a takeover');
          await page.getByRole('button',{name:'Take Control',exact:true}).click();
          await page.getByRole('button',{name:'Return control',exact:true}).waitFor();
          assert.equal(takeovers,1);
          await page.getByRole('button',{name:'Browser Options'}).click();
          await page.getByRole('menuitem',{name:'Console & Recording'}).waitFor();
          await page.keyboard.press('Escape');
          await back.click();
          assert.equal(await editor.textContent(),'Draft preserved across Browser');
          assert(Math.abs(await region.evaluate(element=>element.scrollTop)-beforeBrowser)<=2);
          await latest.click();

          const marker = `Intake fixture ${name} ${width}`;
          const replyGate=Promise.withResolvers();
          f.plans.set(assistant.agentId,[{run:async session=>{
            if(!loseEvents) await replyGate.promise;
            const response=await session.tool('ponderosa_message',{text:'Reply for '+marker+'.'});
            assert(response.success,response.text);
          }}]);
          let release;
          const held = new Promise(resolve=>{ release=resolve; });
          await page.route('**/api/**/agents/*/messages',async route=>{
            if(route.request().method()==='POST'&&route.request().postDataJSON().text===marker) await held;
            await route.continue();
          });
          await editor.fill(marker);
          const send=page.getByRole('button',{name:'Send Message',exact:true});
          await send.evaluate((button,text)=>{
            button.addEventListener('click',()=>{
              const time=()=>performance.timeOrigin+performance.now();
              const region=document.querySelector('.chat-scroll-region');
              window.__sendTimes={tap:time()};
              const sample=()=>{
                for(const row of region.querySelectorAll('.chat-message-frame')){
                  if(!window.__sendTimes.pending && row.textContent.includes(text)) window.__sendTimes.pending=time();
                  if(!row.textContent.includes('Reply for '+text+'.')) continue;
                  window.__sendTimes.replyMounted??=time();
                  const bounds=row.getBoundingClientRect(),viewport=region.getBoundingClientRect();
                  if(bounds.height>0 && bounds.bottom>viewport.top && bounds.top<viewport.bottom){
                    window.__sendTimes.reply=time();
                    return;
                  }
                }
                if(time()-window.__sendTimes.tap<8000) requestAnimationFrame(sample);
              };
              requestAnimationFrame(sample);
            },{capture:true,once:true});
          },marker);
          const detailPath='/api/branches/engine/agents/'+assistant.agentId;
          let detailReads=0;
          page.on('response',response=>{
            if(response.ok()&&new URL(response.url()).pathname===detailPath) detailReads++;
          });
          if(loseEvents) await page.evaluate(()=>{window.__dropEvents=true;});
          const responsePromise=page.waitForResponse(response=>response.request().method()==='POST' &&
            /\/agents\/[^/]+\/messages$/.test(new URL(response.url()).pathname) && response.request().postDataJSON().text===marker);
          try {
            await send.click();
            await region.getByText(marker,{exact:true}).waitFor();
            assert.equal(await region.getByText(marker,{exact:true}).count(),1);
          } finally { release(); }
          const receipt=await (await responsePromise).json();
          if(!loseEvents) {
            try {
              const preparing=region.getByRole('status',{name:'Preparing reply',exact:true});
              await preparing.waitFor({timeout:4000}).catch(async error=>{
                const health=f.ok(await f.api('GET',`/api/branches/engine/conversations/${assistant.chatId}/agent-health`));
                const detail=await f.detail(assistant.agentId,'/api/branches/engine');
                console.error(JSON.stringify({health,run:detail.runs.at(0),status:await page.getByRole('status').allTextContents()}));
                throw error;
              });
              assert.equal(await preparing.count(),1);
            } finally { replyGate.resolve(); }
          }
          await page.waitForFunction(()=>Boolean(window.__sendTimes?.reply),undefined,{timeout:8000}).catch(async error=>{
            console.error(JSON.stringify({receipt,detailReads,dropped:await page.evaluate(()=>window.__droppedEvents),times:await page.evaluate(()=>window.__sendTimes),
              newest:(await f.detail(assistant.agentId,'/api/branches/engine')).messages.slice(-4).map(message=>message.text),
              browserText:(await region.innerText()).slice(-900)}));
            throw error;
          });
          if(loseEvents){
            assert(await page.evaluate(()=>window.__droppedEvents)>0,'projection event loss was exercised');
            assert(detailReads>0,'canonical detail was refetched');
          }
          assert.equal(await region.getByText('Reply for '+marker+'.',{exact:true}).count(),1);
          await region.getByRole('status',{name:'Preparing reply',exact:true}).waitFor({state:'hidden'});
          const times=await page.evaluate(()=>window.__sendTimes);
          const sample=store.sqlite.prepare(`SELECT a.created_at committed,r.created_at leased,i.submitted_at submitted
            FROM agent_activations a JOIN scheduler_run_activations attached ON attached.activation_id=a.id
            JOIN scheduler_runs r ON r.id=attached.run_id JOIN scheduler_prompt_injections i ON i.run_id=r.id
            WHERE a.id=? AND i.kind='turn' AND i.submitted_at IS NOT NULL`).get(receipt.deliveryId);
          const metrics={tapToPending:times.pending-times.tap,tapToCommit:Date.parse(sample.committed)-times.tap,
            commitToLease:Date.parse(sample.leased)-Date.parse(sample.committed),
            leaseToSubmit:Date.parse(sample.submitted)-Date.parse(sample.leased),
            submitToVisible:times.reply-Date.parse(sample.submitted)};
          for(const duration of Object.values(metrics))assert(Number.isFinite(duration)&&duration>=-1,JSON.stringify(metrics));
          measured.push({name,width,...metrics});
          await region.locator('.chat-message-frame').filter({hasText:marker}).getByRole('status',{name:'Saved in chat',exact:true}).waitFor();
          assert.deepEqual(errors,[]);
          await page.reload();
          await region.getByText(marker,{exact:true}).waitFor();
          assert.equal(await region.getByText(marker,{exact:true}).count(),1);
          if(failReceipts){
            assert(receiptFailures>0,'the exact receipt endpoint returned controlled failures');
            assert.equal(receiptOverlap,false,'one in-flight receipt per exact owner and batch');
            for(const attempts of receiptAttempts.values()){
              assert(attempts.every((at,index)=>index<3||at-attempts[index-3]>=1000),'bounded receipt refresh attempts');
            }
          }
          // WebKit can report same-origin fetches canceled by reload as access
          // control errors. The intact row after reload still proves the read.
          assert.deepEqual(errors.filter(error=>name!=='webkit'||!error.endsWith(' due to access control checks.')),[]);
          console.log(name,width,'composer, touch/resize, local zone, Tasks, Activity and durable message passed;',JSON.stringify(metrics));
        } finally {await context.close();}
      }
    } finally {await browser.close();}
  }
  const mobile=measured.filter(sample=>sample.width<600).map(sample=>sample.tapToPending).sort((a,b)=>a-b);
  const p95=mobile[Math.ceil(mobile.length*.95)-1];
  console.log('Mobile fixture tap-to-pending p95 (ms)',p95.toFixed(1));
  assert(p95<100,'mobile fixture pending p95 below 100 ms');
} finally {await f.dispose();}
