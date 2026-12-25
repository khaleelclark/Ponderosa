// Built Ponderosa and Branches with real usage routes/cache and inert accounts.
import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PROVIDER_CREDIT_AUTHORITY_MS} from '@ponderosa/core';
import {createServer} from '../../apps/server/dist/app.js';
import {normalizeCodexProviderUsage} from '../../packages/engines/dist/provider-usage.js';
import {parseCodexLoginStatus} from '../../packages/engines/dist/auth.js';
import {until} from '../shared/fixture.mjs';

const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const root=await mkdtemp(path.join(tmpdir(),'ponderosa-credit-qualification-'));
const reads={codex:0,claude:0};
let turns=0, usedPercent=100, account='fixture-a', failure=false, balance='1234.5678', unlimited=false, identityKnown=true;
let accountReads=0, identityHold, usageHold;
let proactiveProbe;
const accountLabel=()=>account+'@example.invalid';
const accountIdentity=()=>({fingerprint:account,accountLabel:accountLabel()});
const adapter=id=>({
  id,displayName:id==='codex'?'Codex':'Claude',
  listModels:()=>[{id:'fixture',label:'Fixture'}],listEfforts:()=>[],defaultModel:()=>'fixture',
  async *seed(){turns++;assert.fail('Unexpected model turn');},
  async *continue(){turns++;assert.fail('Unexpected model turn');},
});
const codex={
  ...adapter('codex'),
  async readProviderUsageAccountIdentity(){
    accountReads++;
    if(identityHold)await identityHold.promise;
    return identityKnown ? accountIdentity() : undefined;
  },
  async readProviderUsageSnapshot({onAccountIdentity}){
    reads.codex++;
    const identity=accountIdentity();
    onAccountIdentity(identity);
    if(failure)throw Error('Synthetic provider usage failure');
    const bucket={limitId:'codex',secondary:{
      usedPercent,windowDurationMins:10080,resetsAt:Math.floor(Date.now()/1000)+600,
    },credits:{hasCredits:true,unlimited,balance},rateLimitReachedType:usedPercent===100?'rate_limit_reached':null};
    const usage=normalizeCodexProviderUsage({account:{email:accountLabel()}},{rateLimitsByLimitId:{codex:bucket}});
    if(usageHold)await usageHold.promise;
    return {identity,usage};
  },
};
const claude={
  ...adapter('claude'),
  async readProviderUsage(){
    reads.claude++;
    return {provider:'claude',windows:[{id:'week',label:'Current week',usedPercent:17}],
      source:'provider-command',fetchedAt:new Date().toISOString()};
  },
};
const app=createServer({
  dataDir:path.join(root,'data'),allowedBrowseRoots:[root],logger:false,
  webDist:fileURLToPath(new URL('../../apps/web/dist',import.meta.url)),
  engines:[codex,claude].map(adapter=>({adapter,isInstalled:()=>true,
    authStatus:async options=>{
      if(adapter.id!=='codex')return {authenticated:true};
      if(options?.proactiveAuthRefresh&&proactiveProbe){
        proactiveProbe.starts++;
        return proactiveProbe.result.promise;
      }
      return parseCodexLoginStatus('Logged in using ChatGPT');
    },
    availabilityProbe:async()=>({available:true})})),
});
let browser;
const api=async(method,url,payload)=>{
  const response=await app.inject({method,url,payload,
    ...(method==='POST'?{headers:{'idempotency-key':randomUUID()}}:{})});
  assert.ok(response.statusCode<300,`${url}: ${response.statusCode} ${response.body}`);
  return response.json();
};
const prime=async id=>{
  await api('POST',`/api/provider-usage/${id}/refresh`);
  await until(async()=> (await api('GET','/api/provider-usage')).providers.some(
    item=>item.provider===id&&item.status==='fresh'&&!item.refreshing),'fresh '+id+' panel');
};
const codexState=async (query='')=>(await api('GET','/api/provider-usage'+query)).providers.find(item=>item.provider==='codex');
try {
  const origin=await app.listen({port:0,host:'127.0.0.1'});
  const core=await api('POST','/api/chats',{label:'Fixture Chat',defaultEngine:'codex'});
  const branch=await api('POST','/api/branches',{name:'Fixture Branch',idempotencyKey:randomUUID()});
  const chat=await api('POST',`/api/branches/${branch.id}/chats`,{label:'Fixture Branch Chat',defaultEngine:'codex'});
  const urls=[
    ['Ponderosa',`/projects/${core.projectId}/chats/${core.id}`],
    ['Branches','/branches?'+new URLSearchParams({branch:branch.id,tab:'chats',chat:chat.id})],
  ];
  await prime('claude');
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH??'/usr/bin/google-chrome',headless:true,args:['--no-sandbox']});
  for(const [product,url] of urls)for(const phone of [false,true]){
    usedPercent=100; balance='1234.5678'; failure=false; account='fixture-a'; unlimited=false; identityKnown=true;
    await prime('codex');
    const before={...reads};
    const context=await browser.newContext({locale:'en-US',serviceWorkers:'block',viewport:phone?{width:390,height:844}:{width:1365,height:900},isMobile:phone,hasTouch:phone});
    try{
      const page=await context.newPage();
      page.setDefaultTimeout(15000);
      await page.clock.install();
      const errors=[],refreshRequests=[];
      page.on('pageerror',error=>errors.push(error.message));
      page.on('request',request=>{
        if(request.method()==='POST'&&new URL(request.url()).pathname.includes('/provider-usage/'))refreshRequests.push(request.url());
      });
      const stream=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/workspace/stream'));
      await page.goto(origin+url);
      await stream;
      await page.getByLabel('Message',{exact:true}).waitFor();
      const badge=page.getByRole('button',{name:'Open Provider Usage: Codex · Credits',exact:true});
      const openUsage=async()=>{
        const usage=page.getByRole('button',{name:/^Open Provider Usage/});
        if(await usage.isVisible())await usage.click();
        else{
          await page.getByRole('button',{name:'Chat Settings And Actions',exact:true}).click();
          await page.getByRole('menuitem',{name:'Provider Usage',exact:true}).click();
        }
      };
      if(phone)await openUsage();
      else await badge.click();
      await page.getByText('1,234.57',{exact:true}).waitFor();
      await page.getByText('7 days',{exact:true}).waitFor();
      await page.getByText(/^Resets /).waitFor();
      await page.getByText(/eligible additional Codex usage/).waitFor();

      const balanceText=page.getByText('1,234.57',{exact:true});
      const creditLabel=page.locator('[aria-label="Open Provider Usage: Codex · Credits"]');
      if(product==='Ponderosa'&&!phone){
        const codexAuth=async ()=>(await api('GET','/api/engines')).find(item=>item.id==='codex');
        const initial=await codexAuth();
        const clock=Date.now;
        const beforeCheck=accountReads;
        const probe={starts:0,result:Promise.withResolvers()};
        const check=Promise.withResolvers();
        const newerContext=await browser.newContext({locale:'en-US',serviceWorkers:'block',viewport:{width:1365,height:900}});
        const readWorkspaceStream=async cursor=>{
          const response=await fetch(origin+'/api/workspace/stream',{
            signal:AbortSignal.timeout(5_000),
            ...(cursor ? {headers:{'Last-Event-ID':String(cursor)}} : {}),
          });
          assert.equal(response.status,200);
          const reader=response.body.getReader();
          const decoder=new TextDecoder();
          let trace='';
          try{
            while(!trace.slice(0,trace.lastIndexOf('\n\n')).includes(cursor ? '"creditRevokedThrough"' : 'event: heartbeat')){
              const chunk=await reader.read();
              assert.equal(chunk.done,false);
              trace+=decoder.decode(chunk.value,{stream:true});
            }
            return trace;
          }finally{await reader.cancel();}
        };
        proactiveProbe=probe;
        identityHold=check;
        let newerPage, replayCursor, beforeRevocation;
        try{
          await page.evaluate(()=>window.dispatchEvent(new Event('visibilitychange')));
          await until(()=>accountReads>beforeCheck,'older account check started');
          await balanceText.waitFor({state:'hidden'});
          let whilePending;
          try {
            Date.now=()=>Date.parse(initial.authObservedAt)+26_000;
            whilePending=await codexAuth();
          } finally {
            Date.now=clock;
          }
          assert.equal(whilePending.authentication,'authenticated');
          assert.equal(whilePending.authObservedAt,initial.authObservedAt);
          assert.equal(probe.starts,1);
          identityHold=undefined;
          check.resolve();
          await balanceText.waitFor();
          assert.equal(await creditLabel.count(),1);
          const initialStream=await readWorkspaceStream();
          replayCursor=JSON.parse(initialStream.match(/event: workspace_status\ndata: (.+)\n/u)[1]).cursor;

          newerPage=await newerContext.newPage();
          const connected=newerPage.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/workspace/stream'));
          await newerPage.goto(origin+url);
          await connected;
          await newerPage.getByRole('button',{name:'Open Provider Usage: Codex · Credits',exact:true}).click();
          await newerPage.getByText('1,234.57',{exact:true}).waitFor();
          beforeRevocation=accountReads;
        }finally{
          identityHold=undefined;
          check.resolve();
          probe.result.resolve({authenticated:false,status:'unknown',reason:'probe_failed',source:'cli_status'});
        }
        try{
          await balanceText.waitFor({state:'hidden',timeout:5_000});
          assert.equal(await creditLabel.count(),0);
          await page.getByText('100% used',{exact:true}).waitFor();
          const replay=await readWorkspaceStream(replayCursor);
          const events=[...replay.matchAll(/^data: (.+)$/gmu)].map(match=>JSON.parse(match[1]));
          const revocations=events.filter(envelope=>envelope.event?.creditRevokedThrough);
          assert.equal(revocations.length,1,'the workspace reconnect replays one cutoff');
          assert.equal(revocations[0].replayed,true);
          assert.ok(revocations[0].id>replayCursor);
          await newerPage.waitForFunction(id=>Number(sessionStorage.getItem('ponderosa.workspace.cursor.v2'))>=id,revocations[0].id);
          await newerPage.getByText('1,234.57',{exact:true}).waitFor();
          assert.equal(await newerPage.locator('[aria-label="Open Provider Usage: Codex · Credits"]').count(),1);
          const fallback=await codexAuth();
          assert.equal(fallback.authentication,'authenticated');
          assert.equal(fallback.authObservedAt,initial.authObservedAt);
          assert.equal(accountReads,beforeRevocation,'the cutoff clears old projections without a browser read');
          assert.deepEqual(reads,before,'neither proof nor replay refreshes the quota');
        }finally{await newerContext.close();}
        assert.equal(probe.starts,1);
        proactiveProbe=undefined;
        await page.getByRole('button',{name:'Close Provider Usage',exact:true}).click();
        await openUsage();
        await balanceText.waitFor();
        console.log(JSON.stringify({olderCardAndBadgeCleared:true,newerCardAndBadgePreserved:true,replayedCutoffs:1,cachedAuthPreserved:true,
          proactiveProbes:probe.starts,accountReadsForMountedProofs:beforeRevocation-beforeCheck,accountReadsForCutoff:0,additionalQuotaReads:0}));
      }
      const beforeIdle=accountReads;
      account='fixture-b';
      await page.clock.fastForward(PROVIDER_CREDIT_AUTHORITY_MS+1_000);
      await balanceText.waitFor({state:'hidden'});
      assert.equal(await creditLabel.count(),0);
      assert.equal(accountReads,beforeIdle,'the mounted card and badge expire without account polling');
      await page.getByText('100% used',{exact:true}).waitFor();

      await page.clock.setSystemTime(new Date());
      const reconnect=()=>page.evaluate(()=>{
        window.dispatchEvent(new Event('offline'));
        window.dispatchEvent(new Event('online'));
      });
      account='fixture-a';
      await reconnect();
      await balanceText.waitFor();
      account='fixture-b';
      const beforeFocus=accountReads;
      const hold=Promise.withResolvers();
      identityHold=hold;
      try{
        await page.evaluate(()=>window.dispatchEvent(new Event('visibilitychange')));
        await until(()=>accountReads>beforeFocus,'focus account check');
        await balanceText.waitFor({state:'hidden'});
      }finally{
        identityHold=undefined;
        hold.resolve();
      }
      await until(()=>page.getByRole('button',{name:'Refresh',exact:true}).isEnabled(),'focus check settled');
      assert.equal(await balanceText.count(),0);
      account='fixture-a';
      await reconnect();
      await balanceText.waitFor();

      account='fixture-b';
      const beforeObservedSwitch=accountReads;
      assert.equal((await codexState()).data.credits,undefined);
      await balanceText.waitFor({state:'hidden'});
      assert.equal(await page.getByText('fixture-a@example.invalid',{exact:true}).count(),0);
      assert.equal(await creditLabel.count(),0);
      const observedSwitchAccountReads=accountReads-beforeObservedSwitch;
      assert.equal(observedSwitchAccountReads,1,'the workspace signal clears mounted credits without a browser read');
      account='fixture-a';
      await reconnect();
      await balanceText.waitFor();
      await page.getByRole('button',{name:'Claude',exact:true}).click();
      await page.getByText('17% used',{exact:true}).waitFor();
      assert.equal(await page.getByText('Credits remaining',{exact:true}).count(),0);
      await page.getByRole('button',{name:'Codex',exact:true}).click();
      await page.getByText('1,234.57',{exact:true}).waitFor();
      assert.deepEqual(reads,before,'opening and switching tabs use the same existing account snapshots');

      await page.getByRole('button',{name:'Close Provider Usage',exact:true}).click();
      identityKnown=false;
      const unknown=await codexState();
      assert.equal(unknown.data.credits,undefined);
      assert.equal(unknown.data.windows[0].usedPercent,100);
      identityKnown=true;
      account='fixture-b';
      for(const state of [await codexState(),await codexState('?refresh=stale')]){
        assert.equal(state.data.credits,undefined);
        assert.equal(state.data.windows[0].usedPercent,100);
      }
      const reopened=page.waitForResponse(response=>new URL(response.url()).search==='?refresh=stale'&&
        new URL(response.url()).pathname.endsWith('/provider-usage'));
      await openUsage();
      await reopened;
      await page.getByText('100% used',{exact:true}).waitFor();
      await until(()=>page.getByRole('button',{name:'Refresh',exact:true}).isEnabled(),'account check completed');
      assert.equal(await page.getByText('Credits remaining',{exact:true}).count(),0);
      assert.equal(await page.getByText('1,234.57',{exact:true}).count(),0);
      assert.deepEqual(reads,before,'an account check never refreshes quota');
      await page.getByRole('button',{name:'Close Provider Usage',exact:true}).click();
      if(!phone)await page.getByRole('button',{name:'Open Provider Usage: Codex · 100%',exact:true}).waitFor();
      account='fixture-a';
      await openUsage();
      await page.getByText('1,234.57',{exact:true}).waitFor();

      usedPercent=42;
      await page.getByRole('button',{name:'Refresh',exact:true}).click();
      await page.getByText('42% used',{exact:true}).waitFor();
      await page.getByText('1,234.57',{exact:true}).waitFor();
      assert.equal(await page.getByText(/eligible additional Codex usage/).count(),0);
      assert.equal(refreshRequests.length,1);
      assert.deepEqual(reads,{codex:before.codex+1,claude:before.claude});
      await page.getByRole('button',{name:'Close Provider Usage',exact:true}).click();
      if(!phone)await page.getByRole('button',{name:'Open Provider Usage: Codex · 42%',exact:true}).waitFor();

      if(product==='Ponderosa'&&!phone){
        await openUsage();
        await page.getByText('1,234.57',{exact:true}).waitFor();
        const refresh=()=>page.getByRole('button',{name:'Refresh',exact:true}).click();
        usedPercent=100; failure=true;
        await refresh();
        await page.getByText(/ · stale$/).waitFor();
        await page.getByText('1,234.57',{exact:true}).waitFor();
        assert.equal(await page.getByText(/eligible additional Codex usage/).count(),0);
        const staleReads={...reads};
        await page.clock.fastForward(PROVIDER_CREDIT_AUTHORITY_MS+1_000);
        await balanceText.waitFor({state:'hidden'});
        await page.getByText(/ · stale$/).waitFor();
        assert.deepEqual(reads,staleReads);
        await page.clock.setSystemTime(new Date());
        await page.getByRole('button',{name:'Close Provider Usage',exact:true}).click();
        await openUsage();
        await balanceText.waitFor();
        await page.getByText(/ · stale$/).waitFor();
        assert.deepEqual(reads,staleReads);

        const retry=()=>page.getByRole('button',{name:'Try Again',exact:true}).click();
        account='fixture-b';
        await retry();
        await page.getByText('Credits remaining',{exact:true}).waitFor({state:'hidden'});
        await page.getByRole('button',{name:'Try Again',exact:true}).waitFor();
        assert.equal(await page.getByText('1,234.57',{exact:true}).count(),0);

        failure=false; balance='0';
        await retry();
        await page.getByText('fixture-b@example.invalid',{exact:true}).waitFor();
        await page.getByText('0.00',{exact:true}).waitFor();
        assert.equal(await page.getByText(/eligible additional Codex usage/).count(),0);
        balance='-52.5';
        await refresh();
        await page.getByText('-52.50',{exact:true}).waitFor();
        assert.equal(await page.getByText(/eligible additional Codex usage/).count(),0);
        unlimited=true; balance=null;
        await refresh();
        await page.getByText('Unlimited',{exact:true}).waitFor();
        await page.getByText(/eligible additional Codex usage/).waitFor();
        console.log(JSON.stringify({sameAccountStale:true,staleCreditExpiry:true,changedAccountCleared:true,zeroAndNegative:true,unlimited:true}));
      }
      if(!phone){
        const togglePath=product==='Ponderosa'?'/api/workspace/preferences':'/api/engines/codex';
        const toggle=enabled=>api('PATCH',togglePath,togglePath==='/api/engines/codex'
          ?{enabled}:{providerAvailability:{codex:enabled}});
        if(product==='Branches')await openUsage();
        const oldBalance=page.getByText(product==='Ponderosa'?'Unlimited':'1,234.57',{exact:true});
        await oldBalance.waitFor();
        const cutoffBeforeDisable=(await codexState()).creditsObservation;
        const oldUsage=Promise.withResolvers();
        const beforeOldUsage=reads.codex;
        usageHold=oldUsage;
        try {
          await api('POST','/api/provider-usage/codex/refresh');
          await until(()=>reads.codex===beforeOldUsage+1,'pre-disable usage collection');
          await toggle(false);
          await oldBalance.waitFor({state:'hidden',timeout:5_000});
          assert.equal(await creditLabel.count(),0);
          await toggle(true);
        } finally {
          usageHold=undefined;
          oldUsage.resolve();
        }
        const afterOldUsage=await until(async()=>{
          const state=await codexState();
          return !state.refreshing&&state;
        },'pre-disable usage settles');
        assert.equal(afterOldUsage.data?.credits,undefined,'old usage cannot reappear after re-enable');
        assert.equal(afterOldUsage.data?.rateLimitReachedType,undefined);
        assert.equal(await oldBalance.count(),0);
        unlimited=false; balance='15.25';
        await prime('codex');
        const freshUsage=await codexState();
        assert.equal(freshUsage.data.credits.balance,'15.25');
        assert.equal(freshUsage.creditsObservation.scope,cutoffBeforeDisable.scope);
        assert.ok(freshUsage.creditsObservation.order>cutoffBeforeDisable.order);
        await reconnect();
        await page.getByText('15.25',{exact:true}).waitFor();
        console.log(JSON.stringify({togglePath,disableClearedMountedProof:true,oldUsageRejectedAfterReenable:true,freshSameAccountProof:true}));
      }
      assert.deepEqual(errors,[]);
      assert.equal(turns,0);
      console.log(JSON.stringify({product,viewport:phone?'390x844':'1365x900',codexAndClaude:true,
        idleCreditExpiry:true,idleAccountReads:0,observedSwitchCleared:true,observedSwitchAccountReads,focusAndReconnect:true,
        localizedBalance:true,directAccountSwitch:true,unknownIdentity:true,oneSharedRefresh:true,additionalQuotaReads:0,modelTurns:turns}));
    }finally{await context.close();}
  }
}finally{
  await browser?.close();
  await app.close();
  await rm(root,{recursive:true,force:true});
}
