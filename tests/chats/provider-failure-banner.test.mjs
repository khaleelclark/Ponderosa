import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require=createRequire(new URL('../../apps/web/package.json',import.meta.url)), React=require('react'),ts=require('typescript');
const widget=name=>Object.assign(()=>null,{displayName:name}),mui=new Proxy({},{get:(o,key)=>o[key]??=(widget(key))});
const Banner=widget('ChatLiveBanner'),Delivery=widget('MessageDeliveryStatus'),Usage=widget('ProviderQuotaIndicator');
const engines=[
  {id:'codex',displayName:'Codex',providerUsageCommand:'/status'},
  {id:'claude',displayName:'Claude',providerUsageCommand:'/usage'},
  {id:'antigravity',displayName:'Antigravity'},
];
function harness(messages,extra={}){
  let index=0;const values=[],calls=[],exports={};
  vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../../apps/web/src/components/ProviderFailureBanner.tsx',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText,{exports,Date,Map,Set,Error,require:name=>({react:{...React,useEffect(){},useState:initial=>{const i=index++;if(!(i in values))values[i]=initial;return[values[i],v=>values[i]=v]}},'@mui/material':mui,'@tanstack/react-query':{useQueryClient:()=>({invalidateQueries:async input=>calls.push(['invalidate',input])})},'../api':{api:{recheckEngine:async provider=>{calls.push(['recheck',provider]);if(extra.recheckError)throw extra.recheckError;}}},'../queryKeys':{queryKeys:{engines:{all:['engines']}}},'./chat/ChatLiveBanner':{ChatLiveBanner:Banner},'./MessageDeliveryStatus':{MessageDeliveryStatus:Delivery},'./ProviderUsageCenter':{ProviderQuotaIndicator:Usage},'./WorkspaceReadOnlyContext':{useWorkspaceReadOnly:()=>false}}[name]??require(name))});
  const render=()=>{index=0;return [...walk(exports.ProviderFailureBanner({projectId:'p',messages,engines,agents:[{id:'a',title:'Full multiword Agent name'}],...extra}))]};
  return{render,calls,exports};
}
function* walk(node){if(!React.isValidElement(node))return;yield node;for(const child of React.Children.toArray(node.props.children))yield*walk(child)}
const text=node=>React.isValidElement(node)?React.Children.toArray(node.props.children).map(text).join(''):String(node??'');
const receipt=(category,extra={})=>({activationId:'exact-work',targetAgentId:'a',state:'failed',updatedAt:'2026-10-23T20:00:00Z',attemptCount:1,canRetry:true,providerFailure:{category,providerId:'codex',recovery:'action_required',runId:'failed-run',...extra}});
for(const[category,expected]of[['quota_exhausted','Codex usage limit reached'],['rate_limit','Codex limited this request'],['throttled','Codex is temporarily limiting requests'],['capacity','Codex is temporarily at capacity'],['unavailable','Codex is temporarily unavailable']])test('UI014 actual Chat banner and Details: '+category,()=>{
 const r=receipt(category),h=harness([{text:'Exact retained request',deliveryReceipts:[r]}]);
 let nodes=h.render();assert.equal(nodes.find(n=>n.type===Banner).props.singleLine,true);assert.match(text(nodes.find(n=>n.type===Banner)),new RegExp(expected));
 assert.equal(nodes.find(n=>n.type===mui.Dialog).props.open,false);
 nodes.find(n=>n.type===mui.ButtonBase).props.onClick();nodes=h.render();assert.equal(nodes.find(n=>n.type===mui.Dialog).props.open,true);
 assert.match(nodes.map(text).join(' '),/Full multiword Agent Name|Exact retained request/);
 const delivery=nodes.find(n=>n.type===Delivery);assert.equal(delivery.props.hideCancelAction,true);assert.equal(delivery.props.receipts[0],r,'Use existing exact-ID retry/duplicate-work controls');
 assert.equal(nodes.find(n=>n.type===Usage).props.preferredProvider,'codex');
 if(category==='quota_exhausted')assert.match(nodes.map(text).join(' '),/provider did not report a reset time/);
 if(category==='rate_limit')assert.match(nodes.map(text).join(' '),/cannot yet confirm whether this is temporary throttling or an exhausted allowance/);
});
test('UI014 Details use canonical reset/retry state, deduplicate exact work and recheck never clears it or retries work',async()=>{
 const r=receipt('quota_exhausted',{providerId:'claude',resetAt:'2026-10-24T01:00:00Z',recovery:'scheduled',nextRetryAt:'2026-10-24T01:00:00Z'});
 const message={text:'Retained',deliveryReceipts:[r]},h=harness([message,message]);
 h.render().find(n=>n.type===mui.ButtonBase).props.onClick();let nodes=h.render();
 assert.equal(nodes.filter(n=>n.type===Delivery).length,1);assert.match(nodes.map(text).join(' '),/Provider-reported reset/);
 await nodes.find(n=>n.type===mui.Button&&text(n)==='Recheck Claude').props.onClick();await new Promise(setImmediate);nodes=h.render();
 assert.deepEqual(h.calls.map(c=>c[0]),['recheck','invalidate']);assert.equal(h.render().filter(n=>n.type===Delivery).length,1);assert.match(nodes.map(text).join(' '),/does not confirm that its usage allowance has reset/);
 const stopped=harness([{text:'Stopped',deliveryReceipts:[receipt('rate_limit',{recovery:'stopped'})]}]);assert.match(stopped.render().map(text).join(' '),/Automatic retries stopped/);
 const empty=harness([]);assert.ok(!empty.render().some(n=>n.type===Banner));assert.match(empty.render().map(text).join(''),/No active provider interruptions/);
});

test('UI014 shared broadcasts count affected deliveries, not duplicated user messages',()=>{
 const a=receipt('quota_exhausted'),b={...a,activationId:'another-work',targetAgentId:'another-agent'};
 const h=harness([{text:'One message to two agents',deliveryReceipts:[a,b]}]);
 const banner=h.render().find(node=>node.type===Banner);assert.match(text(banner),/2 deliveries/);assert.doesNotMatch(text(banner),/2 messages/);
});


test('UI014 all represented interruption rows open exact canonical errors, with truthful missing-pointer and recheck behavior',async()=>{
 for(const category of ['quota_exhausted','rate_limit','throttled','capacity','unavailable'])for(const activityId of ['a:activity:17',undefined]){
  const opened=[],h=harness([{text:'Exact retained request',deliveryReceipts:[receipt(category,{activityId})]}],{onOpenError:(...args)=>opened.push(args)});
  h.render().find(node=>node.type===mui.ButtonBase).props.onClick();let nodes=h.render();
  const words=nodes.map(text).join(' ');if(category==='unavailable'){assert.match(words,/provider.*unavailable/iu);assert.match(words,/Earlier changes may remain\./);assert.match(words,/Review the full error before manual retry\./);assert.doesNotMatch(words,/limited this request|Review usage/);}
  const full=nodes.find(node=>node.type===mui.Button&&text(node)===(activityId?'View Full Error':'View Failed Run'));assert(full);
  await nodes.find(node=>node.type===mui.Button&&text(node)==='Recheck Codex').props.onClick();await new Promise(setImmediate);nodes=h.render();
  assert.match(nodes.map(text).join(' '),category==='unavailable'?/Provider checked; retained work is unchanged\./:/does not confirm that its usage allowance has reset/);
  full.props.onClick();assert.deepEqual(opened,[['a','failed-run',activityId]]);assert.equal(h.render().find(node=>node.type===mui.Dialog).props.open,false);
  assert.deepEqual(h.calls.map(call=>call[0]),['recheck','invalidate'],'Viewing the error never retries retained work');
 }
});


test('UI014 recheck retains the available public API cause and uses its fallback for non-Error failures',async()=>{
 const publicMessage='Provider authentication was rejected.';
 for(const recheckError of [new Error(publicMessage),{message:'Unverified object text'},new Error('')]){
  const h=harness([{text:'Exact retained request',deliveryReceipts:[receipt('unavailable')]}],{recheckError});
  h.render().find(node=>node.type===mui.ButtonBase).props.onClick();
  await h.render().find(node=>node.type===mui.Button&&text(node)==='Recheck Codex').props.onClick();
  await new Promise(setImmediate);
  const words=h.render().map(text).join(' ');
  assert.match(words,recheckError instanceof Error&&recheckError.message?new RegExp(publicMessage):/Could not recheck the provider/);
  assert.doesNotMatch(words,/Unverified object text/);assert.deepEqual(h.calls.map(call=>call[0]),['recheck']);
 }
});

test('provider interruptions use the roster name and only show supported usage controls',()=>{
 const h=harness([{text:'Retained',deliveryReceipts:[receipt('rate_limit',{providerId:'antigravity'})]}]);
 h.render().find(node=>node.type===mui.ButtonBase).props.onClick();
 const nodes=h.render();
 assert.match(text(nodes.find(node=>node.type===Banner)),/Antigravity limited this request/);
 assert.ok(nodes.some(node=>node.type===mui.Button&&text(node)==='Recheck Antigravity'));
 assert.ok(!nodes.some(node=>node.type===Usage));
});
