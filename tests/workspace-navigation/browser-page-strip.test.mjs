import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';

const webRoot=fileURLToPath(new URL('../../apps/web/',import.meta.url));
const require=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const {createRsbuild}=require('@rsbuild/core'),{pluginReact}=require('@rsbuild/plugin-react');
const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');

test('Browser tabs, Chrome Sharing, and Pine preview work with keyboard and touch',async t=>{
 await mkdir(path.join(webRoot,'node_modules/.cache'),{recursive:true});
 const root=await mkdtemp(path.join(webRoot,'node_modules/.cache/browser-tabs-'));
 let browser,preview;
 t.after(async()=>{await browser?.close();await preview?.server.close();await rm(root,{recursive:true,force:true});});
 await writeFile(path.join(root,'entry.tsx'),`
 import React from 'react';import {createRoot} from 'react-dom/client';
 import {ThemeProvider,createTheme} from '@mui/material/styles';import CssBaseline from '@mui/material/CssBaseline';
 import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
 import {AgentBrowserDialog} from ${JSON.stringify(path.join(webRoot,'src/components/AgentBrowserDialog.tsx'))};
 import {ProjectBrowserDialog} from ${JSON.stringify(path.join(webRoot,'src/components/ProjectBrowserDialog.tsx'))};
 import {BrowserPageStrip} from ${JSON.stringify(path.join(webRoot,'src/components/browser/BrowserPageStrip.tsx'))};
 const params=new URLSearchParams(location.search);window.events=[];
 function App(){const [active,setActive]=React.useState('a');const [guard,setGuard]=React.useState('normal');
 window.setGuard=setGuard;
 const pages=Array.from({length:guard==='limit'?30:2},(_,i)=>({id:i===0?'a':i===1?'b':String(i),title:i===0?'Alpha':i===1?'Beta':'Page '+i,closable:true,active:i===0}));
 return <ThemeProvider theme={createTheme({palette:{mode:params.get('theme')||'light'}})}><CssBaseline/><BrowserPageStrip pages={guard==='empty'?[]:pages} activePageId={active} canManage={guard!=='readonly'} busy={guard==='busy'} onNew={guard==='noadd'?undefined:()=>window.events.push('new')} onActivate={id=>{window.events.push('activate:'+id);setActive(id)}} onClose={id=>window.events.push('close:'+id)}/></ThemeProvider>}
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 createRoot(document.getElementById('root')!).render(params.has('panel') ?
  <QueryClientProvider client={client}>{params.has('agent') ?
   <AgentBrowserDialog projectId="project" conversationId="chat" agentId="agent" runId="run" agentTitle="Test Agent" onClose={()=>{}}/> :
   <ProjectBrowserDialog embedded projectId="project" conversationId="chat" open onClose={()=>{}}/>}</QueryClientProvider> : <App/>);`);
 const rsbuild=await createRsbuild({cwd:webRoot,rsbuildConfig:{plugins:[pluginReact()],source:{entry:{index:path.join(root,'entry.tsx')}},output:{distPath:{root:path.join(root,'dist')}},html:{templateContent:'<!doctype html><html><body><div id="root"></div></body></html>'},server:{host:'127.0.0.1',port:38429,open:false}}});
 await rsbuild.build();preview=await rsbuild.preview();
 browser=await chromium.launch({executablePath:process.env.PONDEROSA_BROWSER_EXECUTABLE||'/usr/bin/google-chrome',headless:true});
 const results=[];const evidence=process.env.PONDEROSA_TABLIST_EVIDENCE;
 if(evidence)await mkdir(evidence,{recursive:true});
 for(const mobile of [false,true])for(const theme of ['light','dark']){
  const context=await browser.newContext({viewport:mobile?{width:390,height:844}:{width:1440,height:962},deviceScaleFactor:mobile?3:1,isMobile:mobile,hasTouch:mobile});
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${preview.port}/?theme=${theme}`);
  const tabs=page.getByRole('tablist',{name:'Browser Pages'}),add=page.getByRole('button',{name:'New Browser Tab'});
  await tabs.waitFor();await add.waitFor();await page.evaluate(()=>document.fonts.ready);
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('[role=tablist]')).display==='flex');
  const structure=await tabs.evaluate(el=>({children:[...el.children].map(x=>({role:x.getAttribute('role'),name:x.getAttribute('aria-label')})),nestedAdd:!!el.querySelector('[aria-label="New Browser Tab"]')}));
  const id=`${mobile?'mobile':'desktop'}-${theme}`;
  if(evidence){await page.screenshot({path:path.join(evidence,id+'.png')});await writeFile(path.join(evidence,id+'.html'),await page.content());await writeFile(path.join(evidence,id+'.json'),JSON.stringify({structure,errors},null,2));}
  assert.equal(structure.nestedAdd,false,'New browser tab must be outside tablist');
  assert.deepEqual(structure.children.map(x=>x.role),['tab','tab']);
  assert.equal(await page.getByRole('tab',{name:'Alpha',exact:true}).getAttribute('aria-selected'),'true');
  const beta=page.getByRole('tab',{name:'Beta',exact:true});await beta.focus();await page.keyboard.press('Enter');
  assert.equal(await beta.getAttribute('aria-selected'),'true');
  const alpha=page.getByRole('tab',{name:'Alpha',exact:true});await alpha.focus();await page.keyboard.press('Space');
  assert.equal(await alpha.getAttribute('aria-selected'),'true');
  await page.keyboard.press('Delete');
  if(mobile)await add.tap();else await add.click();
  assert.deepEqual(await page.evaluate(()=>window.events),['activate:b','activate:a','close:a','new']);
  await page.getByRole('button',{name:'Close Beta',exact:true}).click();
  assert.deepEqual(await page.evaluate(()=>window.events),['activate:b','activate:a','close:a','new','close:b']);
  for(const guard of ['readonly','busy','limit']){await page.evaluate(g=>window.setGuard(g),guard);await page.waitForFunction(()=>document.querySelector('[aria-label="New Browser Tab"]')?.disabled);assert.equal(await add.isDisabled(),true);}
  await page.evaluate(()=>window.setGuard('noadd'));await add.waitFor({state:'detached'});assert.equal(await tabs.getByRole('tab').count(),2);
  await page.evaluate(()=>window.setGuard('empty'));await tabs.waitFor({state:'detached'});
  assert.deepEqual(errors,[]);results.push({id,status:'pass',structure,viewport:await page.evaluate(()=>({width:innerWidth,height:innerHeight,dpr:devicePixelRatio})),errors});await context.close();
 }
 // Simulate the transport in a disposable Chrome profile. No real site is contacted.
 for (const mobile of [false, true]) {
  const context=await browser.newContext({viewport:{width:mobile?390:1000,height:700},isMobile:mobile,hasTouch:mobile});
  const page=await context.newPage(), errors=[], inputs=[], controlRequests=[], accessRequests=[];
  page.on('pageerror', error=>errors.push(error.message));
  page.setDefaultTimeout(7_000);
  const tabs=[{id:'alpha',windowId:'11',title:'Alpha',closable:true},{id:'beta',windowId:'11',title:'Beta',closable:true},{id:'gamma',windowId:'42',title:'Gamma',closable:true}];
  const local={id:'local',status:'ready',location:'local',controlOwner:'operator',controlEpoch:1,localActionUncertain:false,pages:tabs,activePageId:'alpha',capabilities:{multiPage:true}};
  const pine={id:'pine',status:'ready',location:'hosted',controlOwner:'operator',controlEpoch:1,controllerAgentTitle:'Test Agent',controllerAgentId:'agent',controllerRunId:'run',pages:tabs.map(({windowId,...tab})=>tab),activePageId:'alpha',capabilities:{multiPage:true}};
  let connection=false, chromeShared=false, activityAt;
  const frameData=await page.evaluate(()=>{
   const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;
   const ctx=canvas.getContext('2d');ctx.fillStyle='#edf1f5';ctx.fillRect(0,0,640,360);
   ctx.fillStyle='#293647';ctx.font='24px sans-serif';ctx.fillText('Synthetic browser page',32,50);
   ctx.fillStyle='#fff';ctx.fillRect(32,74,576,110);
   return canvas.toDataURL().split(',')[1];
  });
  const png=Buffer.from(frameData,'base64');
  await page.route('**/api/**', async route=>{
   const request=route.request(), url=new URL(request.url()), pathname=url.pathname;
   const json=data=>route.fulfill({json:data});
   if(pathname==='/api/saved-browser')return json({browser:{profileId:'synthetic-pine'}});
   if(pathname.endsWith('/browser/preferences'))return json({rememberSignIns:false});
   if(pathname.endsWith('/browser-location')){
    assert.equal(pathname,'/api/projects/chat-browser%3Av1%3Achat/agents/agent/browser-location');
    return json({kind:pine.controlOwner==='agent'?'saved':local.controlOwner==='agent'?'chat':'none',runId:'run'});
   }
   if(pathname.endsWith('/members'))return json([{id:'agent',title:'Test Agent'}]);
   if(pathname.endsWith('/saved-browser-access'))return json({agentIds:accessRequests.length?['agent']:[]});
   if(pathname.endsWith('/saved-browser-access/agent')){accessRequests.push(request.postDataJSON());return json({agentIds:['agent']});}
   if(pathname.endsWith('/local-browser/pair')){
    if(request.method()==='GET')return json({enabled:true,wholeChrome:true});
    assert.deepEqual(request.postDataJSON(),{mode:'chrome'});
    return json({code:'synthetic-pairing-code',expiresAt:'2099-01-01T00:00:00Z'});
   }
   if(pathname.endsWith('/local-browser'))return json([{id:'fixture-chrome',instanceId:'synthetic-instance',connected:true,shareAllWindows:chromeShared,claimed:connection}]);
   if(pathname.endsWith('/local-browser/fixture-chrome/connect')){connection=true;return json({ok:true});}
   const state=pathname.includes('/saved-browser/')?pine:local;
   if(pathname.endsWith('/browser'))return !pathname.includes('/runs/')&&(state===pine||connection)?json(state):route.fulfill({status:404,json:{error:'No session'}});
   if(pathname.endsWith('/frame-stream'))return route.fulfill({status:503});
   if(pathname.endsWith('/viewport'))return json({ok:true});
   if(pathname.endsWith('/frame')){
    const pageId=url.searchParams.get('pageId');
    if(state===pine&&pageId==='alpha')activityAt??=Date.now();
    return route.fulfill({contentType:'image/png',body:png,headers:{'x-ponderosa-browser-frame':JSON.stringify({
      pageId,viewport:{width:640,height:360},...(state===pine&&pageId==='alpha'&&{activity:{pageId,kind:'click',x:185,y:100,at:activityAt}})
    })}});
   }
   if(pathname.endsWith('/browser/input')){inputs.push(request.postDataJSON());return json(state);}
   if(pathname.endsWith('/browser/control')){
    const body=request.postDataJSON();
    controlRequests.push(body);
    state.controlOwner=body.owner;state.controlEpoch++;
    state.controllerAgentTitle=body.owner==='agent'?'Test Agent':undefined;
    state.browser=body.browser;
    return json(state);
   }
   if(pathname.includes('/pages/')&&pathname.endsWith('/active')){
    state.activePageId=decodeURIComponent(pathname.split('/').at(-2));
    return json(state);
   }
   return route.fulfill({status:404,json:{error:'Unknown fixture endpoint'}});
  });
  const activate=locator=>mobile?locator.tap():locator.click();
  await page.goto(`http://127.0.0.1:${preview.port}/?panel`);
  await activate(page.getByRole('button',{name:'Connect This Chrome'}));
  await page.getByRole('button',{name:'Enable Sharing In Chrome'}).waitFor();
  assert.equal(await page.getByRole('button',{name:'Enable Sharing In Chrome'}).isDisabled(),true);
  await activate(page.getByRole('button',{name:'Create Pairing Code'}));
  assert.equal(await page.getByLabel('Pairing Code', {exact:false}).inputValue(),'synthetic-pairing-code');
  chromeShared=true;
  await activate(page.getByRole('button',{name:'Use This Chrome'}));
  const window1=page.getByRole('tablist',{name:'Window 1'}),window2=page.getByRole('tablist',{name:'Window 2'});
  await window1.waitFor();await window2.waitFor();
  assert.deepEqual(await window1.getByRole('tab').allTextContents(),['Alpha','Beta']);
  await activate(window2.getByRole('tab',{name:'Gamma'}));
  await window2.getByRole('tab',{name:'Gamma',selected:true}).waitFor();
  const localBeta=window1.getByRole('tab',{name:'Beta'});
  await localBeta.focus();await page.keyboard.press('Space');
  await window1.getByRole('tab',{name:'Beta',selected:true}).waitFor();
  await activate(page.getByRole('button',{name:'Reload Page'}));
  await activate(page.getByRole('button',{name:'Let Agent Work'}));
  await activate(page.getByRole('menuitem',{name:'This Chrome',exact:true}));
  await activate(page.getByRole('menuitem',{name:'Give Control to Test Agent'}));
  await page.getByText('This Chrome · Test Agent has control',{exact:true}).waitFor();
  assert.equal(controlRequests.at(-1).browser,'chrome');
  assert.deepEqual(accessRequests,[]);
  await activate(page.getByRole('button',{name:'Use Myself',exact:true}));
  await activate(page.getByRole('button',{name:'Let Agent Work'}));
  await activate(page.getByRole('menuitem',{name:'This Chrome with Pine fallback'}));
  await activate(page.getByRole('menuitem',{name:'Give Control to Test Agent'}));
  await page.getByText('This Chrome · Test Agent has control · Pine fallback allowed').waitFor();
  assert.deepEqual(accessRequests,[{allowed:true}]);
  assert.equal(controlRequests.at(-1).agentId,'agent');
  assert.equal(controlRequests.at(-1).currentOrNext,true);
  assert.equal(controlRequests.at(-1).browser,'chrome_with_pine_fallback');
  local.localPaused=true;local.controlEpoch++;
  await page.getByText('Chrome sharing is paused.',{exact:false}).waitFor();
  local.status='failed';local.controlOwner='operator';local.localDisconnectReason='offline';local.localFallbackEligible=true;local.controlEpoch++;
  pine.controlOwner='agent';pine.controlEpoch++;
  await page.getByText('This Chrome is offline.',{exact:false}).waitFor();
  await activate(page.getByRole('combobox',{name:'Browser To View'}));
  await activate(page.getByRole('option',{name:'Browser on Pine'}));
  await page.getByRole('option',{name:'Browser on Pine'}).waitFor({state:'detached'});
  const pineTabs=page.getByRole('tablist',{name:'Browser Pages'});
  await pineTabs.getByRole('tab',{name:'Alpha',selected:true}).waitFor();
  const cursor=page.getByLabel('Test Agent browser pointer',{exact:true});
  await cursor.waitFor();
  if(evidence)await page.screenshot({path:path.join(evidence,mobile?'pine-cursor-touch.png':'pine-cursor-desktop.png')});
  await cursor.waitFor({state:'detached'});
  await activate(page.getByRole('button',{name:'Stop Following'}));
  pine.activePageId='gamma';
  await page.getByLabel('Agent Working Tab').waitFor();
  await pineTabs.getByRole('tab',{name:'Gamma'}).getByLabel('Agent Working Tab').waitFor();
  assert.equal(await pineTabs.getByRole('tab',{name:'Alpha',selected:true}).count(),1);
  await activate(page.getByRole('button',{name:'Follow Agent',exact:true}));
  await pineTabs.getByRole('tab',{name:'Gamma',selected:true}).waitFor();
  await activate(page.getByRole('button',{name:'Use Myself',exact:true}));
  await page.getByText('Browser on Pine · You have control').waitFor();
  await Promise.all([
   page.waitForResponse(response=>response.url().endsWith('/browser/input')),
   activate(page.getByRole('button',{name:'Browser Back'}))
  ]);
  assert.equal(controlRequests.at(-1).owner,'operator');
  assert.equal(controlRequests.at(-1).expectedControlEpoch,2);
  await activate(page.getByRole('button',{name:'Let Agent Work'}));
  await activate(page.getByRole('menuitem',{name:'Give Control to Test Agent'}));
  await page.getByText('Browser on Pine · Test Agent has control').waitFor();
  assert.equal(controlRequests.at(-1).owner,'agent');
  assert.equal(controlRequests.at(-1).expectedControlEpoch,3);
  assert.equal(inputs.find(input=>input.key==='BrowserRefresh')?.expectedPageId,'beta');
  assert.equal(inputs.at(-1).key,'BrowserBack');
  assert.equal(inputs.at(-1).expectedPageId,'gamma');
  if(!mobile){
   local.status='ready';local.localPaused=false;local.controlOwner='agent';local.controllerAgentId='agent';local.controllerRunId='run';local.controlEpoch++;
   pine.controlOwner='operator';pine.controlEpoch++;
   await page.goto(`http://127.0.0.1:${preview.port}/?panel&agent`);
   await page.getByRole('tablist',{name:'Window 1'}).waitFor();
   local.status='failed';local.controlOwner='operator';local.controlEpoch++;
   pine.controlOwner='agent';pine.controlEpoch++;
   await page.getByText('Browser on Pine · Test Agent has control').waitFor();
   await page.getByText('This Run moved from Chrome to Pine.',{exact:false}).waitFor();
   await activate(page.getByRole('button',{name:'Use Myself',exact:true}));
   await page.getByText('Browser on Pine · You have control').waitFor();
   await activate(page.getByRole('button',{name:'Return To Agent',exact:true}));
   await page.getByText('Browser on Pine · Test Agent has control').waitFor();
   assert.equal(controlRequests.at(-1).currentOrNext,false);
  }
  assert.deepEqual(errors,[]);
  results.push({id:mobile?'panel-touch':'panel-keyboard',status:'pass',errors});
  await context.close();
 }
 if(evidence)await writeFile(path.join(evidence,'results.json'),JSON.stringify({engine:await browser.version(),results},null,2));
});
