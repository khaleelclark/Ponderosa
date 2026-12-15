import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
const {fixture,until}=await import('../shared/fixture.mjs');

const {chromium,webkit}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const f=await fixture({webDist:fileURLToPath(new URL('../../apps/web/dist/',import.meta.url))});
try {
  const assistant=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
  f.plans.set(assistant.agentId,[{onStart:async session=>{
    const response=await session.tool('ponderosa_message',{text:'Layout fixture\n\n'+Array.from({length:35},(_,i)=>'Paragraph '+i).join('\n\n')});
    assert(response.success,response.text);
  }}]);
  f.ok(await f.api('POST',`/api/branches/engine/agents/${assistant.agentId}/messages`,{text:'Start layout fixture',idempotencyKey:'fixture-layout',activeRunDelivery:'steer'}));
  const origin=await f.listen();
  for(const [name,engine] of Object.entries({chromium,webkit})){
    const browser=await engine.launch(name==='chromium'?{executablePath:'/usr/bin/google-chrome',args:['--no-sandbox']}:{executablePath:process.env.PONDEROSA_WEBKIT_PATH});
    try {
      for(const width of [320,393,1280]){
        const context=await browser.newContext({viewport:{width,height:780},hasTouch:width<600,timezoneId:width===320?'America/New_York':'Europe/London',serviceWorkers:'block'});
        try {
          const page=await context.newPage();
          const errors=[];page.on('pageerror',error=>errors.push(error.message));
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
          const marker = `Intake fixture ${name} ${width}`;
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
              const started=performance.now(),region=document.querySelector('.chat-scroll-region');
              const observer=new MutationObserver(()=>{
                if(!region.textContent.includes(text))return;
                window.__pendingLatency=performance.now()-started;
                observer.disconnect();
              });
              observer.observe(region,{childList:true,subtree:true,characterData:true});
            },{capture:true,once:true});
          },marker);
          try {
            await send.click();
            await region.getByText(marker,{exact:true}).waitFor();
            assert.equal(await region.getByText(marker,{exact:true}).count(),1);
          } finally { release(); }
          const latency=await page.evaluate(()=>window.__pendingLatency);
          assert(Number.isFinite(latency),'Pending frame is measured from the send click');
          await region.locator('.chat-message-frame').filter({hasText:marker}).getByRole('status',{name:'Saved in chat',exact:true}).waitFor();
          assert.deepEqual(errors,[]);
          await page.reload();
          await region.getByText(marker,{exact:true}).waitFor();
          assert.equal(await region.getByText(marker,{exact:true}).count(),1);
          // WebKit can report same-origin fetches canceled by reload as access
          // control errors. The intact row after reload still proves the read.
          assert.deepEqual(errors.filter(error=>name!=='webkit'||!error.endsWith(' due to access control checks.')),[]);
          console.log(name,width,'composer, touch/resize, local zone and one durable message passed; pending ms:',latency.toFixed(1));
        } finally {await context.close();}
      }
    } finally {await browser.close();}
  }
} finally {await f.dispose();}
