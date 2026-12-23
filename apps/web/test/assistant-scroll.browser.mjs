import assert from 'node:assert/strict';
import '../../../tests/shared/workspace-resolution.mjs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const {chromium, webkit} = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');
const engine = process.env.PONDEROSA_MOUNTED_BROWSER || 'chromium';
const webDist = process.env.PONDEROSA_SCROLL_WEB_DIST || fileURLToPath(new URL('../dist', import.meta.url));
const prefix = '/api/branches/engine';

test(`Assistant follows the bottom through resize and elastic scroll in ${engine}`, {timeout:60_000}, async t => {
  const {fixture, until} = await import('../../../tests/shared/fixture.mjs');
  const server = await fixture({webDist});
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.dispose();
  });
  const {app:{agentId}} = server.ok(await server.api('POST','/api/branches/assistant',{initialize:true}));
  server.plans.set(agentId, [{hold:true}]);
  server.ok(await server.api('POST',`${prefix}/agents/${agentId}/messages`,{
    text:'Latest message',idempotencyKey:randomUUID(),activeRunDelivery:'steer',
  }));
  const endpoint = process.env.PONDEROSA_SCROLL_BROWSER_WS;
  const browserType = engine === 'webkit' ? webkit : chromium;
  browser = endpoint ? await browserType.connect(endpoint) : await browserType.launch({
    executablePath: engine === 'webkit' ? process.env.PONDEROSA_WEBKIT_PATH : process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome',
  });
  const page = await browser.newPage({viewport:{width:1280,height:800},serviceWorkers:'block'});
  await page.route('**/api/**', async route => {
    const {pathname} = new URL(route.request().url());
    if (pathname.includes('/reply-streams/')) return route.abort();
    if (!pathname.endsWith(`/agents/${agentId}`) || route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const detail = await response.json();
    const source = detail.messages?.find(message => message.text === 'Latest message');
    if (!source) return route.fulfill({response});
    const history = Array.from({length:12}, (_,index) => ({
      ...source, id:`history-${index}`, communicationEventId:`history-${index}`, deliveryReceipts:[],
      role:'assistant', authorAgentId:agentId, createdAt:new Date(Date.parse(source.createdAt)-60_000*(12-index)).toISOString(),
      text:`History paragraph ${index}\n\n`+'An existing line of transcript. '.repeat(28),
    }));
    return route.fulfill({response,json:{...detail,messages:[...history,...detail.messages]}});
  });
  const origin = await server.listen({host:'127.0.0.1',port:Number(process.env.PONDEROSA_SCROLL_FIXTURE_PORT || 0)});
  await page.goto(origin+'/assistant');
  const region = page.locator('.chat-scroll-region');
  const latest = page.getByRole('button',{name:'Scroll to latest'});
  const lastMessage = region.getByText('Latest message',{exact:true});
  await lastMessage.waitFor();
  const distance = () => region.evaluate(el => el.scrollHeight-el.clientHeight-el.scrollTop);
  const wheel = async delta => {
    if (engine === 'webkit') {
      // WPE's remote wheel driver can drop or overlap gestures during this fixture.
      await region.evaluate((el,delta) => {
        el.dispatchEvent(new WheelEvent('wheel',{deltaY:delta}));
        el.scrollTop += delta;
      },delta);
      return;
    }
    await region.hover();
    await page.mouse.wheel(0,delta);
  };
  const wheelUp = pixels => wheel(-pixels);

  for (const input of ['wheel','End']) {
    await until(async () => await distance() <= 1, 'initial bottom');
    await region.focus();
    await wheelUp(440);
    await latest.waitFor();
    await region.evaluate((el, delayEnd) => {
      const row = el.querySelector('.chat-message-frame:last-of-type');
      let trustedEnd = false;
      if (delayEnd) el.addEventListener('keydown', event => {
        trustedEnd = event.isTrusted && event.key === 'End' && document.activeElement === el;
      }, {once:true});
      const content = el.firstElementChild;
      // Simulate a row expanding before React processes the scroll at the old end.
      const grow = event => {
        if (el.scrollHeight-el.clientHeight-el.scrollTop > 1) return;
        el.removeEventListener('scroll',grow,true);
        content.style.paddingBottom = `${(parseInt(content.style.paddingBottom,10) || 0) + 96}px`;
        row.dataset.resizedDuringScroll = 'true';
        if (delayEnd && trustedEnd && event.isTrusted) {
          // Delay consumption of the final native sample past the gesture window.
          const start = performance.now();
          while (performance.now() - start < 260) { /* Hold the renderer. */ }
          row.dataset.endStallMs = String(performance.now() - start);
        }
      };
      el.addEventListener('scroll',grow,true);
    }, input === 'End');
    if (input === 'wheel') {
      await wheel(600);
    } else {
      await page.keyboard.press('End');
    }
    const resized = region.locator('[data-resized-during-scroll]');
    await resized.waitFor();
    if (input === 'End') {
      assert(Number(await resized.getAttribute('data-end-stall-ms')) >= 260,
        'A focused trusted End reaches the old boundary before the delayed notification');
    }
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(await distance() <= 1, `${input} returned to a ${await distance()}px gap`);
    assert(await latest.isHidden());
    assert(await lastMessage.evaluate(node => {
      const viewport = node.closest('.chat-scroll-region').getBoundingClientRect();
      const rect = node.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom;
    }));
    await wheelUp(440);
    await latest.waitFor();
    // Sample the settled position, after any final compositor wheel frames.
    let previousDistance=await distance();
    await until(async()=>{
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(resolve)));
      const currentDistance=await distance(), stable=currentDistance===previousDistance;
      previousDistance=currentDistance;
      return stable;
    },'settled reading position');
    const anchor = await region.evaluate(el => {
      const resized = el.querySelector('[data-resized-during-scroll]');
      delete resized.dataset.endStallMs;
      delete resized.dataset.resizedDuringScroll;
      const top = el.getBoundingClientRect().top;
      const row = [...el.querySelectorAll('.chat-message-frame')].find(row => row.getBoundingClientRect().bottom > top);
      const body = row.querySelector('.chat-message-body');
      const offset = body.getBoundingClientRect().top - top;
      // Grow an earlier row so staying on the same message requires an actual correction.
      el.querySelector('.chat-message-frame').style.paddingBottom = '96px';
      return {id:row.id,offset};
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const offset = await region.evaluate((el,id) => document.getElementById(id).querySelector('.chat-message-body')
      .getBoundingClientRect().top - el.getBoundingClientRect().top, anchor.id);
    assert(Math.abs(offset-anchor.offset) <= 2, `${input} moved the reading anchor by ${offset-anchor.offset}px`);
    assert(await latest.isVisible());
    await latest.click();
  }

  // Replay Safari's out-of-range scrollTop samples independently of the OS gesture driver.
  const elasticFrame = offset => region.evaluate(async (el,offset) => {
    const native = Object.getOwnPropertyDescriptor(Element.prototype,'scrollTop');
    Object.defineProperty(el,'scrollTop',{
      configurable:true,
      get:() => el.scrollHeight-el.clientHeight+offset,
      set:value => native.set.call(el,value),
    });
    try {
      el.dispatchEvent(new Event('scroll'));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    } finally {
      delete el.scrollTop;
    }
  },offset);

  for (const input of ['wheel','shortcut']) {
    await wheelUp(440);
    await latest.waitFor();
    if (input === 'wheel') {
      await wheel(600);
    } else {
      await latest.click();
    }
    await latest.waitFor({state:'hidden'});
    for (const offset of [22,19,0]) {
      await elasticFrame(offset);
      assert(await latest.isHidden(), `${input} lost follow mode during the elastic return at +${offset}px`);
    }
    assert(await distance() <= 1);

    // Replay the in-bounds move observed in the idle Safari Assistant.
    await region.evaluate(el => { el.scrollTop -= 218; });
    await until(async () => await distance() <= 1, 'unrequested browser scroll is corrected');
    assert(await latest.isHidden());

    await wheelUp(engine === "webkit" ? 60 : 12);
    await latest.waitFor();
    const readingDistance = await distance();
    await page.waitForTimeout(800);
    await region.evaluate(el => { el.scrollTop -= 218; });
    await until(async () => Math.abs(await distance()-readingDistance) <= 1, 'late browser scroll preserves the reading anchor');
    assert(await latest.isVisible());
    await latest.click();
  }
  await region.evaluate(el => {
    // Cancellation can happen after the controller's wheel listener has run.
    el.addEventListener('wheel', event => event.preventDefault(), {once:true});
    el.dispatchEvent(new WheelEvent('wheel',{deltaY:-218,cancelable:true}));
    el.scrollTop -= 218;
  });
  await until(async () => await distance() <= 1, 'canceled wheel cannot authorize a later scroll');
  await region.evaluate(async el => {
    const nested = document.createElement('div');
    nested.style.cssText = 'position:fixed;left:0;top:0;width:10px;height:10px;overflow:auto';
    const content = nested.appendChild(document.createElement('div'));
    content.style.height = '100px';
    el.appendChild(nested);
    nested.scrollTop = 50;
    content.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-20}));
    nested.scrollTop = 30;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    nested.remove();
    el.scrollTop -= 218;
  });
  await until(async () => await distance() <= 1, 'nested wheel stays scoped to the nested scroller');
  const nestedBoundary = overscrollBehavior => region.evaluate(async (el, behavior) => {
    const nested = document.createElement('div');
    nested.style.cssText = 'position:fixed;left:0;top:0;width:10px;height:10px;overflow:auto';
    nested.style.overscrollBehaviorY = behavior;
    const content = nested.appendChild(document.createElement('div'));
    content.style.height = '100px';
    el.appendChild(nested);
    try {
      content.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-218}));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      el.scrollTop -= 218;
    } finally {
      nested.remove();
    }
  }, overscrollBehavior);
  await nestedBoundary('contain');
  await until(async () => await distance() <= 1, 'contained no-op wheel cannot authorize outer idle motion');
  assert(await latest.isHidden());
  await nestedBoundary('auto');
  await latest.waitFor();
  assert(Math.abs(await distance()-218) <= 1, 'the same wheel can chain at an uncontained edge');
  await latest.click();
  await wheelUp(440);
  await latest.waitFor();
  await region.evaluate(el => el.dispatchEvent(new WheelEvent('wheel',{deltaY:-218})));
  await latest.click();
  await region.evaluate(el => { el.scrollTop -= 218; });
  await until(async () => await distance() <= 1, 'latest clears an unacknowledged wheel');

});

test(`Assistant keeps the current reading position through cursor pages in ${engine}`, {timeout:240_000}, async t => {
  const {fixture, until} = await import('../../../tests/shared/fixture.mjs');
  const server = await fixture({webDist});
  const {app:{agentId}} = server.ok(await server.api('POST','/api/branches/assistant',{initialize:true}));
  server.plans.set(agentId, [{hold:true}]);
  server.ok(await server.api('POST',`${prefix}/agents/${agentId}/messages`,{
    text:'Latest pagination witness',idempotencyKey:randomUUID(),activeRunDelivery:'steer',
  }));
  let browser;
  const size = 62, total = size * 5;
  const delay = process.env.PONDEROSA_SCROLL_DELAY || 'both';
  const delayAt = phase => delay === 'both' || delay === phase;
  const held = new Map([4,3,2,1].map(page=>[page*size,Promise.withResolvers()]));
  t.after(async () => {
    for(const gate of held.values())gate.resolve();
    await browser?.close();
    await server.dispose();
  });
  const browserType = engine === 'webkit' ? webkit : chromium;
  browser = await browserType.launch({
    executablePath: engine === 'webkit' ? process.env.PONDEROSA_WEBKIT_PATH : process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome',
  });
  const width = Number(process.env.PONDEROSA_SCROLL_WIDTH || 1280);
  const phone = width < 600;
  const page = await browser.newPage({viewport:{width,height:800},isMobile:phone&&engine!=='webkit',hasTouch:phone,serviceWorkers:'block'});
  page.setDefaultTimeout(15000);
  const origin = await server.listen({host:'127.0.0.1',port:0});
  const cursorRequests = [];
  let liveDetail;
  const date = index => new Date(Date.UTC(2025,0,1,0,index)).toISOString();
  const history = end => ({hasMore:end>0,limit:size,cursor:end>0?String(end):undefined});
  await page.route('**/*', async route => {
    const request=route.request(), url=new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.includes('/reply-streams/')) return route.abort();
    if (request.method() !== 'GET') return route.continue();
    const cursor=url.searchParams.get('cursor');
    if (url.pathname === `${prefix}/agents/${agentId}/history/runs`) {
      const end=Number(cursor), start=end-size;
      cursorRequests.push(['runs',cursor]);
      await held.get(end)?.promise;
      const items=Array.from({length:size/2},(_,i)=>{
        const index=start+i*2;
        return {id:`run-${index}`,agentId,title:`Work receipt ${index}`,status:'completed',reason:'turn_completed',
          engine:'codex',startedAt:date(index),updatedAt:date(index),completedAt:date(index),
          activityCounts:{commands:2,tools:1,files:0,errors:0}};
      });
      return route.fulfill({json:{stream:'runs',items,history:history(start)}});
    }
    if (url.pathname !== `${prefix}/agents/${agentId}`) return route.continue();
    const response = cursor===null ? await route.fetch() : undefined;
    if(response)liveDetail=await response.json();
    const detail=liveDetail;
    const source=detail.messages?.find(message=>message.text==='Latest pagination witness');
    if(!source)return route.fulfill({response});
    const end=cursor===null?total:Number(cursor),start=end-size;
    if(cursor!==null){
      cursorRequests.push(['messages',cursor]);
      await held.get(end)?.promise;
    }
    const messages=Array.from({length:size},(_,i)=>{
      const index=start+i;
      const reply=i%2===0;
      return {...source,id:`history-${index}`,communicationEventId:`history-${index}`,deliveryReceipts:[],
        role:reply?'assistant':'user',authorAgentId:reply?agentId:undefined,createdAt:date(index),
        executionId:reply?`run-${index}`:undefined,
        text:`History row ${index}\n\n`+'Ponderosa pagination sample. '.repeat(2+(i%5)*3),
        ...(i%15===0?{attachments:[{id:`file-${index}`,agentId,name:`fixture-${index}.txt`,size:64,mediaType:'text/plain',downloadUrl:'/fixture-download'}]}:{})};
    });
    const decisionAt=date(start+19);
    const decision={id:`fixture-decision-${start}`,projectId:detail.agent.projectId,agentId,conversationId:source.conversationId,
      status:'resolved',mode:'text',question:`Historical Decision ${start}`,options:[],allowOther:true,createdAt:decisionAt};
    return route.fulfill({response,json:{...detail,messages:cursor===null?[...messages,source]:messages,
      decisionEvents:[{id:decision.id,kind:'decision',createdAt:decisionAt,decision}],
      history:history(start),telemetryHistory:{...detail.telemetryHistory,runs:history(start)}}});
  });
  await page.addInitScript(() => {
    const samples = window.scrollSamples = [];
    const record = (kind, el, more = {}) => {
      samples.push({kind, at: Math.round(performance.now()), top: el.scrollTop, height: el.scrollHeight,
        viewport: el.clientHeight, ...more});
      if (samples.length > 80) samples.shift();
    };
    for (const name of ['scroll','wheel']) document.addEventListener(name, e => {
      const el = e.target.closest?.('.chat-scroll-region');
      if (el) {
        record(name, el, {delta: e.deltaY, trusted: e.isTrusted, target: e.target.tagName});
        if (name === 'wheel') requestAnimationFrame(() => record('wheel-frame', el));
      }
      else if (name === 'wheel') samples.push({kind:'missed-wheel',target:e.target.outerHTML?.slice(0,150)});
    }, true);
    const {get, set} = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
    Object.defineProperty(Element.prototype, 'scrollTop', {configurable:true, get, set(value) {
      if (this.matches('.chat-scroll-region')) record('set', this, {value});
      set.call(this, value);
    }});
  });
  await page.goto(origin+'/assistant');
  const region=page.locator('.chat-scroll-region');
  await region.getByText('Latest pagination witness',{exact:true}).waitFor();
  await until(()=>region.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop<=1),'initial latest position');
  await region.evaluate(element=>element.focus({preventScroll:true}));
  const rows=region.locator('.chat-message-frame[id]');
  assert.equal(await rows.count(),size+1);
  const frame=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const read = () => region.evaluate(el => {
    const top=el.getBoundingClientRect().top;
    const rows=[...el.querySelectorAll('.chat-message-frame[id], [data-chat-scroll-row][id]')];
    const row=rows.find(node=>node.getBoundingClientRect().bottom>top);
    const body=row?.querySelector('.chat-message-body')??row;
    return {id:row?.id,offset:body?.getBoundingClientRect().top-top,top:el.scrollTop,height:el.scrollHeight,
      rows:rows.length,native:CSS.supports('overflow-anchor:auto')};
  });
  const moveTo = async (top, delayed = false) => {
    if(engine==='webkit' || delayed){
      // WPE does not reliably apply large wheel inputs. Keep the trusted
      // desktop wheel/keyboard coverage in the independent bottom test.
      await region.evaluate(async (element,{top,delayed})=>{
        element.dispatchEvent(new WheelEvent('wheel',{deltaY:top-element.scrollTop}));
        if (delayed === 'after-frame') {
          await new Promise(resolve => requestAnimationFrame(resolve));
          // Model browser delivery after the original input frame and grace have passed.
          await new Promise(resolve => setTimeout(resolve, 900));
        }
        element.scrollTop=top;
        if (delayed === true) {
          const deadline = performance.now() + 350;
          while (performance.now() < deadline) { /* Delay scroll delivery past the input timeout. */ }
        }
      },{top,delayed});
    }else{
      await region.hover();
      await page.mouse.wheel(0,top-await region.evaluate(el => el.scrollTop));
    }
  };
  const awaitScroll = async (check, label, timeout) => {
    try {
      await until(check,label,timeout);
    } catch (error) {
      console.log(JSON.stringify({width,engine,label,at:await read(),cursorRequests,
        samples:await page.evaluate(()=>window.scrollSamples)}));
      throw error;
    }
  };
  await moveTo(134);
  await awaitScroll(()=>cursorRequests.length===2,'older message and Run cursor requests');
  await moveTo((await read()).top+530, delayAt('reversal'));
  await awaitScroll(async()=>(await read()).top>510,'reader reversed while fetch is held');
  if (phone) await region.evaluate(el => {
    // WPE and desktop Chromium cannot synthesize OS-level phone momentum.
    for (const [type,clientY] of [['touchstart',400],['touchmove',350]]) {
      const event=new Event(type,{bubbles:true});
      Object.defineProperty(event,'touches',{value:[{clientY}]});
      el.dispatchEvent(event);
    }
  });
  await frame();
  // Opt-in native-only comparison. Leaving the active anchor stable after
  // removing its row is a known failure in this mode.
  if (process.env.PONDEROSA_SCROLL_TEST_NATIVE) {
    await region.evaluate(element=>{
      element.style.setProperty('overflow-anchor','auto','important');
      const native=Object.getOwnPropertyDescriptor(Element.prototype,'scrollTop');
      Object.defineProperty(element,'scrollTop',{configurable:true,get:()=>native.get.call(element),set(){}});
    });
    await frame();
  }
  const before=await read();
  held.get(total-size).resolve();
  await until(async()=>await rows.count()===size*2+1,'first cursor applied');
  await frame();
  const offset=await region.evaluate((element,id)=>{
    const row=document.getElementById(id);
    return (row.querySelector('.chat-message-body')??row).getBoundingClientRect().top-element.getBoundingClientRect().top;
  },before.id);
  console.log(JSON.stringify({width,engine,phase:'held-page',before,after:await read(),offset,cursorRequests}));
  assert(Math.abs(offset-before.offset)<=2,`Cursor prepend displaced ${before.id} by ${offset-before.offset}px`);
  if(process.env.PONDEROSA_SCROLL_TEST_NATIVE){
    const removal=await region.evaluate(async (element,id)=>{
      const row=document.getElementById(id);
      const rows=[...element.querySelectorAll('.chat-message-frame[id], [data-chat-scroll-row][id]')];
      const next=rows[rows.indexOf(row)+1];
      const measure=()=>next.getBoundingClientRect().top-element.getBoundingClientRect().top;
      const before=measure();
      row.remove();
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      return {id:next.id,before,after:measure()};
    },before.id);
    console.log(JSON.stringify({width,engine,phase:'native-anchor-removal',...removal}));
    assert(Math.abs(removal.before-removal.after)<=2,'Native anchoring lost the adjacent row when the active anchor was removed');
    return;
  }
  if(phone)await region.evaluate(el=>el.dispatchEvent(new Event('touchend',{bubbles:true})));
  assert.deepEqual(cursorRequests.sort(),[['messages',String(total-size)],['runs',String(total-size)]]);
  for(const end of [total-size*2,total-size*3,total-size*4]){
    await moveTo(210, delayAt('later') && end === total-size*3 ? 'after-frame' : false);
    await awaitScroll(()=>cursorRequests.filter(([,cursor])=>cursor===String(end)).length===2,`cursor ${end} requested`,20_000);
    await frame();
    if (end === 186 || end === 124) {
      console.log(JSON.stringify({width,engine,phase:'cursor-input',end,
        samples:(await page.evaluate(()=>window.scrollSamples)).slice(-9)}));
    }
    const current=await read();
    held.get(end).resolve();
    try {
      await until(async()=>await rows.count()===total-end+size+1,`cursor ${end} applied`,20_000);
    } catch (error) {
      console.log(JSON.stringify({width,engine,phase:'cursor-timeout',end,at:await read(),count:await rows.count(),cursorRequests,
        alerts:await page.getByRole('alert').allTextContents()}));
      throw error;
    }
    await frame();
    const after=await read();
    console.log(JSON.stringify({width,engine,phase:'page',end,before:current,after,cursorRequests}));
    assert.equal(after.id,current.id);
    assert(Math.abs(after.offset-current.offset)<=2,`Cursor ${end} moved its current row`);
  }
  assert.equal(await rows.count(),total+1);
  assert.equal(await region.locator('[id^="decision:fixture-decision-"]').count(),5);
  assert.deepEqual(await rows.evaluateAll(nodes=>[nodes.length,new Set(nodes.map(row=>row.id)).size]),[total+1,total+1]);
  assert.equal(cursorRequests.length,8);
  assert.equal(new Set(cursorRequests.map(JSON.stringify)).size,8);
  const saved=await read();
  assert(saved.id.startsWith('message-history-'), `expected persisted message, got ${saved.id}`);
  // Reload exercises the controller's pagehide flush as well as rehydration.
  // An active timeline can keep rescheduling its idle storage write.
  cursorRequests.length=0;
  await page.reload({waitUntil:'domcontentloaded'});
  const stored=await page.evaluate(id=>JSON.parse(localStorage.getItem(`ponderosa.chat.v1.scroll.agent.${id}`) || '{}'),agentId);
  console.log(JSON.stringify({width,engine,phase:'reload-storage',saved,stored}));
  assert.equal(stored.anchor?.messageId,saved.id,'reload retained the latest reading row');
  const restoredRow=region.locator('#'+saved.id);
  try {
    await restoredRow.waitFor({timeout:25000});
  } catch (error) {
    console.log(JSON.stringify({width,engine,phase:'restore-timeout',saved,at:await read(),cursorRequests}));
    throw error;
  }
  await frame();
  const restored=await read();
  console.log(JSON.stringify({width,engine,phase:'restore',before:saved,after:restored,cursorRequests}));
  const restoredOffset=await restoredRow.evaluate(row=>row.querySelector('.chat-message-body').getBoundingClientRect().top-
    row.closest('.chat-scroll-region').getBoundingClientRect().top);
  assert(Math.abs(saved.offset-restoredOffset)<=2,`Restoration displaced the reading anchor by ${restoredOffset-saved.offset}px`);
  assert(cursorRequests.length>0,'reopening rehydrates older history');
  assert.equal(new Set(cursorRequests.map(JSON.stringify)).size,cursorRequests.length);
  // Exercise the real control without an accessibility-tree walk over the
  // entire transcript. The smaller fixture covers actual pointer activation.
  await page.locator('button[aria-label="Scroll to latest"]').evaluate(button=>button.click());
  await until(()=>region.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop<=1),'explicit jump to latest');
});
