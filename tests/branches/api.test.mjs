import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {AgentStore,BranchStore,CoordinationV3Store,WorkspaceStore} from '@ponderosa/agents';
import {CAPABILITY_IDS,AGENT_PACKAGE_MAX_BYTES,AGENT_PACKAGE_METADATA_MAX_BYTES} from '@ponderosa/core';
import {pushPayload} from '../../apps/server/dist/web-push-delivery.js';
import {AssetStore} from '../../apps/server/dist/assets.js';
import {withFixture,until} from '../shared/fixture.mjs';
import {inertCodex} from '../shared/inert-codex.mjs';

const branch=async(f,name)=>f.ok(await f.api('POST','/api/branches',{name,idempotencyKey:randomUUID()}));
const chat=async(f,owner,key=randomUUID())=>f.ok(await f.api('POST',`/api/branches/${owner.id}/chats`,{label:owner.name,defaultEngine:'codex'},{'idempotency-key':key}));

test('unlabeled rejection displays readable Run History and Results while retaining its recorded seal',async t=>{
 await withFixture(t,async f=>{
  const post=async(path,body)=>f.ok(await f.api('POST',path,body));
  const owner=await branch(f,'Saved rejection'),stepId='historical-approval-'+('x'.repeat(125));
  const published=await post('/api/branches/deploy',{branchId:owner.id,chatId:'',expectedVersionId:'',idempotencyKey:randomUUID(),
   definition:{schema:'ponderosa.branch.v1',name:owner.name,entry:stepId,trigger:{kind:'manual'},controls:[],edges:[],
    steps:[{kind:'human_gate',id:stepId,prompt:'Review the result',editable:false}],
    policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}},bindings:{agents:{},directories:{}}});
  const run=await post(`/api/branches/${published.id}/executions`,{input:'Proposal',occurrenceKey:randomUUID()});
  const url=`/api/branch-executions/${run.id}`,read=async(path='')=>f.ok(await f.api('GET',url+path));
  const gate=await until(async()=>(await read()).gates.find(g=>g.state==='waiting'),'waiting approval');
  const resolved=await post(`/api/branch-gates/${gate.id}/resolve`,{commandKey:randomUUID(),expectedRevision:gate.revision,decision:'reject'});
  const seal=resolved.sealedResults[0],output=`Approval rejected at ${stepId}.`;
  const result={failed:false,output},hash=createHash('sha256').update(JSON.stringify(result)).digest('hex');
  assert.deepEqual(seal.result,result);
  assert.equal(seal.contentHash,hash);
  await f.reopen();
  const runs=f.ok(await f.api('GET',`/api/branches/${published.id}/executions?state=skipped`));
  assert.equal(runs.find(row=>row.id===run.id)?.output,'Approval rejected.');
  const history=await read(),evidence=await read('/full-detail');
  assert.equal(history.execution.output,'Approval rejected.');
  assert.equal(history.executionOutputTruncated,undefined);
  assert.equal(history.steps[0].result.output,'Approval rejected.');
  assert.equal(history.steps[0].resultInRun,true);
  assert.equal(evidence.steps[0].stepId,stepId);
  assert.deepEqual(evidence.sealedResults[0],seal);
  assert.equal((await read('/result')).output,output);
 });
});

test('Run once rejects a stale first submission and replays an accepted reviewed version after publication',async t=>{
 await withFixture(t,async f=>{
  const owner=await branch(f,'Run version'),schedule={scheduleKind:'interval',everyMs:3600000,startsAt:'2099-01-01T00:00:00.000Z'};
  const definition={schema:'ponderosa.branch.v1',name:owner.name,trigger:{kind:'schedule',configRef:'timer'},entry:'script',steps:[{id:'script',kind:'script',runtime:'node',cwdRef:'workspace',timeoutMs:5000,source:"process.stdout.write('verified');"}],controls:[],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}};
  const bindings={agents:{},directories:{workspace:f.root},triggers:{timer:{sourceConfig:schedule,enabled:true}}};
  const publish=async(expectedVersionId,name)=>f.ok(await f.api('POST','/api/branches/deploy',{chatId:'',branchId:owner.id,expectedVersionId,idempotencyKey:randomUUID(),definition:{...definition,name},bindings}));
  const url=`/api/branches/${owner.id}/executions`,source=`/api/branches/${owner.id}/trigger`;
  const reviewed=await publish('',owner.name);
  const intent={occurrenceKey:randomUUID(),input:'reviewed input',expectedVersionId:reviewed.versionId};
  const current=await publish(reviewed.versionId,'New publication');
  const refused=await f.api('POST',url,intent);
  assert.equal(refused.status,400);
  assert.match(refused.body.error,/published workflow version changed/);
  assert.deepEqual(f.ok(await f.api('GET',url)),[]);
  const fresh={...intent,occurrenceKey:randomUUID(),expectedVersionId:current.versionId};
  const afterPublish=f.ok(await f.api('GET',source));
  const accepted=f.ok(await f.api('POST',url,fresh));
  assert.equal(accepted.versionId,current.versionId);
  assert.deepEqual(f.ok(await f.api('GET',source)),afterPublish);
  await publish(current.versionId,'Later publication');
  const replay=f.ok(await f.api('POST',url,fresh));
  assert.equal(replay.id,accepted.id);
  assert.equal(replay.versionId,current.versionId);
  assert.equal(f.ok(await f.api('GET',url)).length,1);
 });
});

test('Branch Chat creation reuses canonical managed folders and idempotency without granting execution ownership or starting a Run',async t=>{
 let store;
 await withFixture(t,async f=>{
  const first=await branch(f,'First'),second=await branch(f,'Second'),key=randomUUID(),created=await chat(f,first,key);
  assert.equal(created.branchId,first.id);assert.equal(created.executionId,undefined);assert.equal((await chat(f,first,key)).id,created.id);
  const foreign=await f.api('POST',`/api/branches/${second.id}/chats`,{label:first.name,defaultEngine:'codex'},{'idempotency-key':key});assert.ok([400,409].includes(foreign.status),JSON.stringify(foreign));assert.equal(store.getConversation(created.id).branchId,first.id);
  const missing=await f.api('POST','/api/branches/missing/chats',{label:'Missing',defaultEngine:'codex'},{'idempotency-key':randomUUID()});assert.equal(missing.status,404);
  assert.equal(f.ok(await f.api('GET',`/api/branches/${first.id}/chats`)).length,1);assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_runs').get().n,0);
  await f.reopen();assert.equal(store.getConversation(created.id).branchId,first.id);assert.equal(f.ok(await f.api('GET',`/api/branches/${first.id}/chats`))[0].id,created.id);
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir))});
});

test('Branch capability routes refuse another Branch and inactive installation resources',async t=>{
 let store;
 await withFixture(t,async f=>{
  const first=await branch(f,'Owned'),second=await branch(f,'Foreign'),owned=await chat(f,first),agent=await f.ok(await f.api('POST',`/api/branches/engine/projects/${owned.projectId}/agents`,{title:'Policy owner',engine:'codex',conversationId:owned.id,idempotencyKey:randomUUID()}));
  const route=`/api/branches/${first.id}/agents/${agent.id}/capabilities`;
  assert.equal((await f.api('GET',route)).status,200);assert.equal((await f.api('GET',`/api/branches/${second.id}/agents/${agent.id}/capabilities`)).status,404);
  const changed=f.ok(await f.api('PUT',route,{revision:0,restrictedCapabilityIds:[CAPABILITY_IDS.managedAgentCreate]}));assert.ok(changed.effective.restrictedCapabilityIds.includes(CAPABILITY_IDS.managedAgentCreate));
  const before=store.sqlite.prepare('SELECT count(*) n FROM capability_policies').get().n;
  const owner=store.sqlite.prepare('SELECT local_id FROM branch_installation_resources WHERE local_id=?').get(agent.id);
  assert.equal(owner,undefined);
  store.sqlite.prepare("INSERT INTO branch_installation_resources(branch_id,package_id,chat_ref,agent_ref,local_id,state) VALUES(?,?,'chat','agent',?,'staging')").run(first.id,'qualification-package',agent.id);
  assert.equal((await f.api('GET',route)).status,404);
  store.sqlite.prepare("UPDATE branch_installation_resources SET state='active' WHERE local_id=?").run(agent.id);
  assert.equal((await f.api('GET',route)).status,200);
  store.sqlite.prepare("UPDATE branches SET deleting=1 WHERE id=?").run(first.id);
  assert.equal((await f.api('GET',route)).status,404);assert.equal(store.sqlite.prepare('SELECT count(*) n FROM capability_policies').get().n,before);
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir))});
});

test('Branch favorites and folders reuse canonical preferences, reject stale edits and survive reopening',async t=>{
 await withFixture(t,async f=>{
  const owner=await branch(f,'Favorite'),preferences=f.ok(await f.api('GET','/api/branches/engine/workspace/preferences')),folder={id:'favorites',name:'Favorites',branchIds:[owner.id],expanded:true,starred:true};
  const changed=f.ok(await f.api('PATCH','/api/branches/engine/workspace/preferences',{branchFolders:[folder],branchFoldersRevision:preferences.revision,branchOrder:[owner.id],branchSort:'custom',starredResourceIds:[`branch:${owner.id}`]}));
  assert.deepEqual(changed.branchFolders,[folder]);
  assert.equal((await f.api('PATCH','/api/branches/engine/workspace/preferences',{branchFolders:[],branchFoldersRevision:preferences.revision})).status,409);
  assert.equal((await f.api('PATCH','/api/branches/engine/workspace/preferences',{branchFolders:[folder,{...folder,id:'duplicate'}],branchFoldersRevision:changed.revision})).status,400);
  assert.equal((await f.api('PATCH','/api/branches/engine/workspace/preferences',{branchFolders:[{...folder,branchIds:['missing']}],branchFoldersRevision:changed.revision})).status,400);
  assert.equal((await f.api('PATCH','/api/branches/engine/workspace/preferences',{branchSort:'invalid'})).status,400);
  f.ok(await f.api('POST','/api/branches/engine/workspace/recent-resources/use',{kind:'branch',resourceId:owner.id}));
  await f.reopen();const replay=f.ok(await f.api('GET','/api/branches/engine/workspace/preferences'));assert.deepEqual(replay.branchFolders,[folder]);assert.deepEqual(replay.starredResourceIds,[`branch:${owner.id}`]);assert.equal(replay.branchSort,'custom');
  const organized=f.ok(await f.api('GET','/api/branches?section=organized'));assert.equal(organized[0]?.id??organized.items?.[0]?.id,owner.id);
 });
});

test('HTTP unsigned Branch webhook intake preserves canonical deduplication, Origin checks and reviewed pause/resume',async t=>{
 let store;
 await withFixture(t,async f=>{
  const owner=await branch(f,'Webhook'),configuration={};
  const deployed=f.ok(await f.api('POST','/api/branches/deploy',{chatId:'',branchId:owner.id,expectedVersionId:'',idempotencyKey:randomUUID(),definition:{schema:'ponderosa.branch.v1',name:'Webhook',trigger:{kind:'webhook',configRef:'source'},entry:'script',steps:[{id:'script',kind:'script',runtime:'node',cwdRef:'workspace',timeoutMs:5000,source:"process.stdout.write('verified');"}],controls:[],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}},bindings:{agents:{},directories:{workspace:f.root},triggers:{source:{sourceConfig:configuration,enabled:true}}}}));
  assert.equal(deployed.webhookSecret,undefined);const trigger=f.ok(await f.api('GET',`/api/branches/${owner.id}/trigger`));assert.equal(trigger.enabled,true);assert.equal(trigger.secretFingerprint,undefined);
  const paused=f.ok(await f.api('PATCH',`/api/branches/${owner.id}/trigger`,{enabled:false,reviewedTrigger:trigger}));assert.equal(paused.enabled,false);
  assert.equal((await f.api('PATCH',`/api/branches/${owner.id}/trigger`,{enabled:true,reviewedTrigger:trigger})).status,409);
  f.ok(await f.api('PATCH',`/api/branches/${owner.id}/trigger`,{enabled:true,reviewedTrigger:paused}));
  const raw='{ "operatorManual":true, "recipientAgentId":"unrelated", "text":"External data" }',event='one-event';
  const headers={'content-type':'application/json','x-ponderosa-event-id':event},url=`/api/trigger-webhooks/${trigger.id}`;
  const accepted=await f.api('POST',url,raw,headers);assert.equal(accepted.status,202,JSON.stringify(accepted));
  const execution=store.sqlite.prepare('SELECT admission_source FROM branch_executions WHERE id=(SELECT branch_execution_id FROM trigger_occurrences WHERE id=?)').get(accepted.body.occurrenceId);assert.equal(execution.admission_source,'automatic');
  assert.equal((await f.api('POST',url,raw,headers)).status,200);
  assert.equal((await f.api('POST',url,JSON.stringify(JSON.parse(raw)),headers)).status,200,'Equivalent canonical JSON replays the same occurrence');
  assert.equal((await f.api('POST',url,{text:'changed'},headers)).status,409);
  assert.equal((await f.api('POST',url,raw,{'content-type':'application/json'})).status,400);
  assert.equal((await f.api('POST',url,'invalid',headers)).status,400);
  assert.equal((await f.api('POST',url,'x'.repeat(1024*1024+1),headers)).status,413);
  assert.equal((await f.api('POST',url,raw,{...headers,'x-ponderosa-timestamp':'0','x-ponderosa-signature':'invalid'})).status,200,'Obsolete network authentication headers do not gate intake');
  assert.equal((await f.api('POST',url,raw,{...headers,authorization:''})).status,200,'Webhook replay needs no operator authentication');
  assert.equal((await f.api('POST',url,raw,{...headers,origin:'https://untrusted.invalid'})).status,403);
  assert.equal((await f.api('POST',url,raw,{...headers,host:'untrusted.invalid'})).status,403);
  for(const eventId of ['second-event','third-event']){
   assert.equal((await f.api('POST',url,raw,{...headers,'x-ponderosa-event-id':eventId})).status,202);
  }
  await f.reopen();const ids=[];let before;
  do{const page=f.ok(await f.api('GET',`/api/branches/${owner.id}/trigger/occurrences?limit=1${before?'&before='+before:''}`));assert.ok(page.every(item=>item.triggerId===trigger.id));ids.push(...page.map(item=>item.id));before=page.length?page.at(-1).id:undefined;}while(before);
  assert.equal(ids.length,3);assert.equal(new Set(ids).size,3);assert.ok(ids.includes(accepted.body.occurrenceId));
  assert.equal((await f.api('GET',`/api/branches/${owner.id}/trigger/occurrences?limit=101`)).status,400);
  assert.equal((await f.api('GET',`/api/branches/${owner.id}/trigger/occurrences?before=${randomUUID()}`)).status,400);
  assert.equal((await f.api('GET',`/api/branches/missing/trigger/occurrences?before=${ids[0]}`)).status,404);
  const portable=f.ok(await f.api('GET',`/api/branches/${owner.id}/package?mode=template`));
  const plan=f.ok(await f.api('POST','/api/branches/install-preview',{package:portable,bindings:{agents:{},directories:{workspace:f.root},triggers:{source:{enabled:true,sourceConfig:{}}}}}));
  const installed=f.ok(await f.api('POST',`/api/branches/installations/${plan.id}/confirm`,{}));assert.equal(installed.state,'completed',installed.error);
  const installedTrigger=f.ok(await f.api('GET',`/api/branches/${installed.branchId}/trigger`));assert.equal(installedTrigger.enabled,true,'Package installation needs no generated secret');
  assert.equal((await f.api('POST',installedTrigger.webhookPath,{text:'installed'},{'x-ponderosa-event-id':'installed-event'})).status,202);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_runs').get().n,0);
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir)),authToken:'controlled-webhook-regression-auth'});
});


test('push destinations retain canonical Branch ownership, nested Chat focus and execution identity',()=>{
 const item={id:'notification',title:'Result',body:'Done',projectId:'p',conversationId:'c',communicationEventId:'message#Build-Coordinator'};
 const owners={getConversation:id=>id==='c'?{branchId:'b',executionId:'e'}:undefined,getAgent:()=>undefined};
 const url=new URL(pushPayload(item,owners).url,'https://example.test');
 assert.equal(url.pathname,'/branches');assert.equal(url.searchParams.get('branch'),'b');assert.equal(url.searchParams.get('execution'),'e');assert.equal(url.searchParams.get('chat'),'c');
 const workspace=new URL(url.searchParams.get('workspace'),'https://example.test');
 assert.equal(workspace.pathname,'/projects/p/chats/c');assert.equal(workspace.searchParams.get('message'),item.communicationEventId);
 assert.equal(pushPayload(item).url,'/projects/p/chats/c?message=message%23Build-Coordinator');
 const gate=new URL(pushPayload({...item,projectId:undefined,conversationId:undefined,branchId:'b',branchExecutionId:'e'}).url,'https://example.test');assert.equal(gate.searchParams.get('tab'),'executions');assert.equal(gate.searchParams.get('execution'),'e');
});


test('portable installation import is canonically validated before opening a form without creating installation plans', async t => {
 let store;
 await withFixture(t, async f => {
  const pkg={schema:'ponderosa.branch-installation.v1',packageId:randomUUID(),mode:'template',exportedAt:new Date().toISOString(),definition:{schema:'ponderosa.branch.v1',name:'Import validation',trigger:{kind:'manual'},entry:'script',steps:[{id:'script',kind:'script',runtime:'node',cwdRef:'workspace',timeoutMs:5000,source:"process.stdout.write('done')"}],controls:[],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}},chats:[],agentBindings:{}};
  const count=()=>store.sqlite.prepare('SELECT count(*) n FROM branch_installation_plans').get().n;
  const before=count();
  assert.equal((await f.api('POST','/api/branches/import-preview',pkg)).status,200);
  const node={ref:'worker',title:'Worker',engine:'codex',managementPermissions:{allowAutomaticDescendantDeletion:false,allowAutomaticDescendantReorganization:false}};
  const agent={schema:'ponderosa.agent-package.v1',mode:'template',kind:'agent',rootRef:'worker',exportedAt:new Date().toISOString(),sourceLabel:'Worker',agents:[node]};
  const invalidAgents={...pkg,chats:[{ref:'chat',title:'Chat',agents:[{ref:'worker',definition:{...agent,agents:{length:1,0:node}}}]}]};
  for(const invalid of [{schema:pkg.schema},{...pkg,definition:undefined},{...pkg,chats:[null]},invalidAgents]) {
   const response=await f.api('POST','/api/branches/import-preview',invalid);
   assert.equal(response.status,400,JSON.stringify(response));
   assert.equal(count(),before);
  }
  const valid={...pkg,chats:[{ref:'chat',title:'Chat',agents:[{ref:'worker',definition:agent}]}]};
  assert.equal((await f.api('POST','/api/branches/import-preview',valid)).status,200);
  assert.equal(count(),before);
 }, {storeFactory:dir=>(store=new AgentStore(dir))});
});

test('BR004 canonical Workflow use drives complete organized metadata and generation-fenced Recent pages',async t=>{
 let store;
 await withFixture(t,async f=>{
  // The mandatory Assistant owns an initial workflow before user workflows exist.
  // Include all initial workflows in the ordinary paged directory assertions.
  const initialResponse=await f.api('GET','/api/branches');
  const initial=f.ok(initialResponse);
  assert.equal(initialResponse.headers['x-collection-has-more'],'false');
  assert.equal(Number(initialResponse.headers['x-total-count']),initial.length);
  assert.ok(initial.some(row=>row.name==='Assistant'),'The default Assistant workflow is visible');
  const owners=[];for(let i=0;i<125;i++)owners.push(await branch(f,'Recent '+String(i).padStart(3,'0')));
  const expectedIds=new Set([...initial,...owners].map(row=>row.id));
  assert.equal(expectedIds.size,initial.length+owners.length);
  const prefs=f.ok(await f.api('GET','/api/branches/engine/workspace/preferences'));
  f.ok(await f.api('PATCH','/api/branches/engine/workspace/preferences',{branchSort:'last_used',branchFolders:[{id:randomUUID(),name:'Complete',expanded:false,branchIds:owners.map(row=>row.id)}],branchFoldersRevision:prefs.revision,starredResourceIds:['branch:'+owners[0].id]}));
  const use=async owner=>f.ok(await f.api('POST','/api/branches/engine/workspace/recent-resources/use',{kind:'branch',resourceId:owner.id}));
  const exact=f.ok(await f.api('GET','/api/branches?search=Recent%200'));assert.equal(exact.length,100);
  const exactResponse=await f.api('GET','/api/branches?search=Recent%200');assert.equal(exactResponse.headers['x-collection-has-more'],'false');
  for(const query of ['search=a&search=b','chatId=a&chatId=b','cursor=a&cursor=b'])assert.equal((await f.api('GET','/api/branches?'+query)).status,400);
  const used=await use(owners[0]);
  const read=async cursor=>f.api('GET','/api/branches'+(cursor?'?cursor='+encodeURIComponent(cursor):''));
  let first=await read();assert.equal(first.status,200);assert.equal(first.body.length,100);assert.equal(first.body[0].id,owners[0].id);assert.equal(first.body[0].lastUsedAt,used.lastUsedAt);assert.equal(Number(first.headers['x-total-count']),expectedIds.size);
  assert.equal((await f.api('GET','/api/branches?before='+owners[0].id)).status,400,'Obsolete cursors must fail visibly instead of repeating page one');
  const cursor=first.headers['x-next-cursor'];assert.ok(cursor);
  const next=await read(cursor);assert.equal(next.status,200);assert.equal(next.body.length,expectedIds.size-100);assert.deepEqual(new Set([...first.body,...next.body].map(row=>row.id)),expectedIds);
  const complete=f.ok(await f.api('GET','/api/branches?section=organized'));assert.equal(complete.length,125);assert.equal(complete.find(row=>row.id===owners[0].id).lastUsedAt,used.lastUsedAt);
  await use(owners[1]);assert.equal((await read(cursor)).status,409);
  first=await read();assert.equal(first.body[0].id,owners[1].id);
  const beforeCreate=first.headers['x-next-cursor'];await branch(f,'New draft');assert.equal((await read(beforeCreate)).status,409);
  first=await read();store.sqlite.prepare('UPDATE branches SET name=? WHERE id=?').run('Renamed',owners[5].id);assert.equal((await read(first.headers['x-next-cursor'])).status,409);
  first=await read();store.sqlite.prepare('UPDATE branches SET deleting=1 WHERE id=?').run(owners[6].id);assert.equal((await read(first.headers['x-next-cursor'])).status,409);assert.ok(!f.ok(await f.api('GET','/api/branches?section=organized')).some(row=>row.id===owners[6].id));
  assert.equal((await f.api('GET','/api/branches?search=not-matching&cursor='+encodeURIComponent(beforeCreate))).status,400);
  await use(owners[1]);const beforeRestart=(await read()).headers['x-next-cursor'];await f.reopen();assert.equal((await read()).body[0].id,owners[1].id);assert.equal((await read(beforeRestart)).status,409);
  f.ok(await f.api('PATCH','/api/branches/engine/workspace/preferences',{branchSort:'alphabetical'}));first=await read();await use(owners[3]);assert.equal((await read(first.headers['x-next-cursor'])).status,200);
  assert.equal(store.sqlite.prepare('SELECT COUNT(*) n FROM scheduler_runs').get().n,0);
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir))});
});

test('one-click Branch Chats resolve Settings once and replay exact receipts across defaults/provider changes and restart',async t=>{
 let store,installed=true;
 await withFixture(t,async f=>{
  const owner=await branch(f,'One-click owner'),key=randomUUID(),input={label:'New Chat',defaultEngine:'codex'},url=`/api/branches/${owner.id}/chats`,headers={'idempotency-key':key};
  f.ok(await f.api('PATCH','/api/workspace/preferences',{engineDefaults:{codex:{model:'first',effort:'medium'}}}));
  const [a,b]=await Promise.all([f.api('POST',url,input,headers),f.api('POST',url,input,headers)]),created=f.ok(a);assert.equal(f.ok(b).id,created.id);assert.equal(created.branchId,owner.id);assert.equal(created.title,'New Chat');
  const project=store.getChatContext(created.id);assert.equal(project.defaultModel,'first');assert.equal(project.defaultEffort,'medium');assert.equal(created.defaultSpeed,'fast');
  f.ok(await f.api('PATCH','/api/workspace/preferences',{engineDefaults:{codex:{model:'second',effort:'high'}}}));
  assert.equal(f.ok(await f.api('POST',url,input,headers)).id,created.id);assert.equal(store.getChatContext(created.id).defaultModel,'first');
  const next=f.ok(await f.api('POST',url,input,{'idempotency-key':randomUUID()}));assert.equal(store.getChatContext(next.id).defaultModel,'second');assert.equal(store.getChatContext(next.id).defaultEffort,'high');
  const other=await branch(f,'Other owner');assert.equal((await f.api('POST',`/api/branches/${other.id}/chats`,input,headers)).status,409);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_runs').get().n,0);assert.equal(store.sqlite.prepare('SELECT count(*) n FROM branch_versions WHERE branch_id=?').get(owner.id).n,0);
  installed=false;await f.reopen();assert.equal(f.ok(await f.api('POST',url,input,headers)).id,created.id);assert.equal(f.ok(await f.api('GET',`${url}?limit=100`)).length,2);
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir)),providerInstalled:()=>installed,modelCatalog:async()=>({models:[{id:'first',label:'First',kind:'alias',source:'provider-probe',efforts:[{id:'medium',label:'Medium'}],defaultEffort:'medium',serviceTiers:[{id:'fast',label:'Fast'}],defaultServiceTier:'fast'},{id:'second',label:'Second',kind:'alias',source:'provider-probe',efforts:[{id:'high',label:'High'}],defaultEffort:'high'}],cliVersion:'fixture',configurationKey:'fixture'})});
});

test('BR010 Chat picker searches before paging, keeps exact ownership and fences Recent cursors after use',async t=>{
 let store;
 await withFixture(t,async f=>{
  const owner=await branch(f,'Picker'),other=await branch(f,'Foreign'),rows=[];
  for(let n=0;n<103;n++){const project=store.createProject({label:n===0?'Oldest target':n<3?'Duplicate':n===3?'Literal %_ title':`Chat ${n}`,chatOwned:true,branchId:owner.id,hostPath:f.root,defaultEngine:'codex'});rows.push(store.getConversation(project.lastConversationId));}
  store.createProject({label:'Oldest target',chatOwned:true,branchId:other.id,hostPath:f.root,defaultEngine:'codex'});
  const base=`/api/branches/${owner.id}/chats`,first=await f.api('GET',base+'?limit=100');f.ok(first);assert.equal(first.body.length,100);assert.equal(first.headers['x-total-count'],'103');assert.ok(!first.body.some(chat=>chat.id===rows[0].id));
  const cursor=first.headers['x-next-cursor'],next=f.ok(await f.api('GET',base+'?limit=100&cursor='+encodeURIComponent(cursor)));assert.equal(next.length,3);assert.equal(new Set([...first.body,...next].map(chat=>chat.id)).size,103);
  assert.deepEqual(f.ok(await f.api('GET',base+'?search=oldest%20TARGET')).map(chat=>chat.id),[rows[0].id]);assert.equal(f.ok(await f.api('GET',base+'?search=Duplicate')).length,2);assert.deepEqual(f.ok(await f.api('GET',base+'?search=%25_')).map(chat=>chat.id),[rows[3].id]);assert.equal(f.ok(await f.api('GET',base+'?search=no-match')).length,0);
  assert.equal((await f.api('GET',base+'?search=target&cursor='+encodeURIComponent(cursor))).status,400);assert.equal((await f.api('GET',`/api/branches/${other.id}/chats?cursor=`+encodeURIComponent(cursor))).status,400);assert.equal((await f.api('GET',base+'?search='+('x'.repeat(201)))).status,400);
  f.ok(await f.api('POST','/api/branches/engine/workspace/recent-resources/use',{kind:'conversation',resourceId:rows[0].id}));assert.equal((await f.api('GET',base+'?cursor='+encodeURIComponent(cursor))).status,409);assert.equal(f.ok(await f.api('GET',base+'?limit=1'))[0].id,rows[0].id);
  assert.equal(f.ok(await f.api('GET',`/api/branches/contexts/${rows[0].id}`)).branchId,owner.id);await f.reopen();assert.equal(f.ok(await f.api('GET',base+'?limit=1'))[0].id,rows[0].id);assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_runs').get().n,0);
 },{storeFactory:dir=>(store=new AgentStore(dir))});
});

test('publication issues preserve canonical messages and stable step/edge identities without publishing',async t=>{
 let store;
 await withFixture(t,async f=>{
  const owner=await branch(f,'Issue navigation');
  const script=(id,cwdRef='root')=>({id,label:'Duplicate Name',kind:'script',runtime:'node',source:'',cwdRef,timeoutMs:5000});
  const definition={schema:'ponderosa.branch.v1',name:'Issue navigation',trigger:{kind:'manual'},entry:'first',steps:[script('first'),script('second')],controls:[],edges:[{id:'next',from:'first',to:'second',on:'success'}],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}};
  const payload={chatId:'',branchId:owner.id,expectedVersionId:'',idempotencyKey:randomUUID(),definition,bindings:{agents:{},directories:{root:f.root}}};
  const versionCount=store.sqlite.prepare('SELECT COUNT(*) n FROM branch_versions').get().n;
  const temporary=d=>{d.steps[1]={id:'second',label:'Duplicate Name',kind:'agent',target:{kind:'ephemeral_agent',templateRef:'temp'},instructions:''};d.templates={temp:{schema:'ponderosa.agent-package.v1',mode:'template',kind:'agent',exportedAt:new Date().toISOString(),sourceLabel:'Team',rootRef:'root',agents:[{ref:'root',title:'Agent',engine:'default',managementPermissions:{allowAutomaticDescendantDeletion:false,allowAutomaticDescendantReorganization:false}}]}};return d.templates.temp.agents[0]};
  const cases=[
   {change:d=>{temporary(d).title=''},nodeId:'second',section:'agent_setup',field:'title',templateMemberRef:'root',message:/Invalid template Agent title/},
   {change:d=>{temporary(d).initialInstructions=42},nodeId:'second',section:'agent_setup',field:'initialInstructions',templateMemberRef:'root',message:/Branch text must be a string/},
   {change:d=>{temporary(d).managerRef='root'},nodeId:'second',section:'agent_setup',field:'managerRef',templateMemberRef:'root',message:/Template root cannot have a manager/},
   {change:d=>{d.steps[1].failure={action:'retry',maxAttempts:0,delayMs:0}},nodeId:'second',section:'failure',field:'failure.maxAttempts',message:/retry attempts must be a whole number/},
   {change:d=>{d.steps[1].failure={action:'retry',maxAttempts:3,delayMs:-1}},nodeId:'second',section:'failure',field:'failure.delayMs',message:/retry delay must be a whole number/},
   {change:d=>{d.steps[1]={id:'second',label:'Duplicate Name',kind:'agent',target:{kind:'persistent_agent',ref:'worker'},instructions:42}},nodeId:'second',section:'task',field:'instructions',message:/Branch text must be a string/},
   {change:d=>{d.edges[0].to='missing'},nodeId:'first',edgeId:'next',section:'connections',field:'to',message:/Invalid graph edge/},
   {change:d=>{d.edges[0].input={kind:'literal',text:42}},nodeId:'first',edgeId:'next',section:'advanced',field:'input',message:/Branch text must be a string/},
   {change:d=>{d.edges[0].loop='yes'},nodeId:'first',edgeId:'next',section:'advanced',field:'loop',message:/Invalid loop edge/},
   {change:d=>{d.steps[1]={id:'second',label:'Duplicate Name',kind:'branch_call',branchRef:'missing'}},nodeId:'second',section:'task',field:'branchRef',message:/Called Branch is missing or unavailable/},
   {change:(d,b)=>{d.steps[1].failure={action:'recover',agentRef:'repair',maxAttempts:1};b.agents.repair=''},nodeId:'second',section:'failure',field:'failure.agentRef',message:/Agent is required/},
   {change:d=>{d.policy.failure={action:'retry',maxAttempts:0,delayMs:0}},section:'settings',field:'failure.maxAttempts',message:/retry attempts must be a whole number/},
   {change:(d,b)=>{d.steps[1].cwdRef='second';b.directories.second=''},nodeId:'second',section:'advanced',field:'cwdRef',message:/Working directory is required/},
   {change:(d,b)=>{d.steps[1].cwdRef='second';b.directories.second=f.root+'/missing-directory'},nodeId:'second',section:'advanced',field:'cwdRef',message:/Working directory does not resolve/},
   {change:d=>{d.steps[1]={id:'second',label:'Duplicate Name',kind:'agent',target:{kind:'persistent_agent',ref:'worker'},instructions:''}},nodeId:'second',section:'task',field:'target',message:/Branch Agent is unavailable/},
  ];
  for(const expected of cases){
   const input=structuredClone(payload);expected.change(input.definition,input.bindings);
   for(const endpoint of ['preview','deploy']){
    const result=await f.api('POST',`/api/branches/${endpoint}`,input);
    assert.equal(result.status,400,JSON.stringify(result));assert.match(result.body.error,expected.message);
    const issue=result.body.issues?.[0];assert.ok(issue,'Canonical validation supplies navigation context');
    assert.equal(result.body.issues.length,1);assert.equal(issue.message,result.body.error);
    for(const key of ['nodeId','edgeId','section','field','templateMemberRef'])assert.equal(issue[key],expected[key],`${key}: ${result.body.error}`);
   }
  }
  assert.equal((await f.api('POST','/api/branches/preview',payload)).status,200,'Existing empty Script acceptance is unchanged');
  assert.equal(store.sqlite.prepare('SELECT COUNT(*) n FROM branch_versions').get().n,versionCount);
  assert.equal(store.sqlite.prepare('SELECT COUNT(*) n FROM branch_executions').get().n,0);
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir))});
});

test('Agent picker team and Chat context comes from canonical membership outside filtered pages',async t=>{
 await withFixture(t,async f=>{
  const owner=await branch(f,'Picker owner'),owned=await chat(f,owner),foreign=await branch(f,'Other owner'),other=await chat(f,foreign);
  const create=async(chat,title,managerAgentId)=>f.ok(await f.api('POST',`/api/branches/engine/projects/${chat.projectId}/agents`,{title,engine:'codex',conversationId:chat.id,managerAgentId,idempotencyKey:randomUUID()}));
  const lead=await create(owned,'Unique lead'),member=await create(owned,'Different member',lead.id);await create(other,'Foreign Agent');
  const leads=f.ok(await f.api('GET',`/api/branches/${owner.id}/agents?limit=1&search=Unique`));
  assert.equal(leads.length,1);assert.equal(leads[0].id,lead.id);assert.equal(leads[0].hasTeam,true);assert.equal(leads[0].chatTitle,owned.title);
  const members=f.ok(await f.api('GET',`/api/branches/${owner.id}/agents?limit=1&search=Different`));
  assert.equal(members[0].id,member.id);assert.equal(members[0].managerTitle,lead.title);assert.equal(members[0].hasTeam,false);
  assert.equal(f.ok(await f.api('GET',`/api/branches/${owner.id}/agents?search=Foreign`)).length,0);
 });
});

test('Assistant bootstrap is single-flight, persistent, editable and disabled until explicit re-enable after role removal',async t=>{
 let store;
 await withFixture(t,async f=>{
  const enable=()=>f.api('POST','/api/branches/assistant',{initialize:true});
  const [one,two]=await Promise.all([enable(),enable()]);const first=f.ok(one),second=f.ok(two);
  assert.equal(first.enabled,true,JSON.stringify(first));assert.equal(first.app.agentId,second.app.agentId);
  const app=first.app,agent=store.getAgent(app.agentId),history=f.ok(await f.api('GET',`/api/branches/engine/agents/${app.agentId}`)).messages;
  assert.equal(app.url,`/apps/${app.agentId}`);assert.equal(app.everyMs,600000);assert.equal(app.automatic,true);assert.equal(app.pauseOnSpeakerRemoval,true,'the generated speaker-only check explicitly declares its lifecycle coupling');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM branches').get().n,1);
  const renamed=f.ok(await f.api('PATCH',`/api/branches/engine/agents/${app.agentId}`,{title:'My Assistant',model:'fixture'}));assert.equal(renamed.id,app.agentId);
  assert.equal(f.ok(await f.api('GET','/api/branches/assistant')).app.agentId,app.agentId);
  assert.deepEqual(f.ok(await f.api('GET',`/api/branches/engine/agents/${app.agentId}`)).messages,history);
  await f.reopen();assert.equal(f.ok(await enable()).app.agentId,app.agentId);
  const schedule=f.ok(await f.api('PUT',`/api/branches/output-apps/${app.agentId}/schedule`,{expectedVersionId:app.versionId,expectedSettingsRevision:app.settingsRevision,automatic:false,everyMs:1200000}));
  assert.equal(schedule.automatic,false);assert.equal(schedule.everyMs,1200000);
  assert.equal(f.ok(await f.api('GET',`/api/branches/${app.branchId}/trigger`)).sourceConfig.whenRunning,'update_current','new Assistant schedules steer and cadence edits preserve the policy');
  assert.equal((await f.api('PUT',`/api/branches/output-apps/${app.agentId}/schedule`,{expectedVersionId:app.versionId,expectedSettingsRevision:app.settingsRevision,automatic:true,everyMs:60000})).status,409);
  f.ok(await f.api('PUT',`/api/branches/output-apps/${app.agentId}`,{enabled:false}));
  assert.equal(f.ok(await enable()).enabled,false,'ordinary initialization never restores a removed speaker');
  assert.equal((await f.api('GET',`/api/branches/output-apps/${app.agentId}`)).status,404);
  const fresh=f.ok(await f.api('POST','/api/branches/assistant',{enabled:true}));assert.equal(fresh.enabled,true);assert.notEqual(fresh.app.agentId,app.agentId);
  assert.equal(store.getAgent(app.agentId).id,agent.id,'old user-owned workflow/Agent are retained');
  store.sqlite.exec("CREATE TEMP TRIGGER refuse_assistant_pause BEFORE UPDATE OF enabled ON trigger_definitions BEGIN SELECT RAISE(ABORT,'Controlled pause failure'); END");
  assert.equal((await f.api('POST','/api/branches/assistant',{enabled:false})).status,409);
  assert.equal(f.ok(await f.api('GET','/api/branches/assistant')).enabled,true,'a failed pause must not claim Assistant disabled');
  store.sqlite.exec('DROP TRIGGER refuse_assistant_pause');
  const disabled=f.ok(await f.api('POST','/api/branches/assistant',{enabled:false}));assert.equal(disabled.enabled,false);
  const kept=f.ok(await f.api('GET',`/api/branches/output-apps/${fresh.app.agentId}`));assert.equal(kept.automatic,false,'disable pauses proactive intake');
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir))});
});

test('output roles reject foreign/ephemeral Agents and duplicate speakers; imports cannot carry installation role authority',async t=>{
 let store;
 await withFixture(t,async f=>{
  const ordinary=await f.createChat('Ordinary'),ordinaryAgent=await f.createAgent(ordinary,'Ordinary Agent');
  assert.equal((await f.api('PUT',`/api/branches/output-apps/${ordinaryAgent.id}`,{enabled:true})).status,409);
  const assistant=f.ok(await f.api('POST','/api/branches/assistant',{enabled:true}));
  const owner=await branch(f,'Another app'),owned=await chat(f,owner);
  const other=f.ok(await f.api('POST',`/api/branches/engine/projects/${owned.projectId}/agents`,{title:'Other output',engine:'codex',conversationId:owned.id,idempotencyKey:randomUUID()}));
  const output=f.ok(await f.api('PUT',`/api/branches/output-apps/${other.id}`,{enabled:true}));assert.equal(output.app.speaker,false);
  assert.equal((await f.api('PUT',`/api/branches/output-apps/${other.id}`,{enabled:true,speaker:true})).status,409);
  assert.equal((await f.api('PATCH','/api/branches/engine/workspace/preferences',{outputApps:{agentIds:[other.id],speakerAgentId:other.id,initialized:true}})).status,400);
  const pkg=f.ok(await f.api('GET',`/api/branches/engine/agents/${assistant.app.agentId}/export?mode=template`));
  assert.equal(JSON.stringify(pkg).includes('speakerAgentId'),false);
  f.ok(await f.api('PUT',`/api/branches/output-apps/${assistant.app.agentId}`,{enabled:true,speaker:false}));
  assert.equal(f.ok(await f.api('PUT',`/api/branches/output-apps/${other.id}`,{enabled:true,speaker:true})).app.speaker,true);
  assert.equal(f.ok(await f.api('GET','/api/branches/assistant')).app.agentId,other.id);
  await f.reopen();assert.equal(f.ok(await f.api('GET','/api/branches/assistant')).app.agentId,other.id);
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir))});
});

test('output URL Agent receives a real controlled-provider direct message and attachment through existing canonical routes',async t=>{
 await withFixture(t,async f=>{
  const status=f.ok(await f.api('POST','/api/branches/assistant',{enabled:true})),app=status.app;
  const detail=f.ok(await f.api('GET',`/api/branches/engine/agents/${app.agentId}`)),previous=detail.runs.map(run=>run.id);
  f.plans.set(app.agentId,[{run:async session=>assert.equal((await session.tool('ponderosa_message',{text:'OUTPUT_APP_REPLY'})).success,true)}]);
  const asset=f.ok(await f.api('POST',`/api/branches/engine/agents/${app.agentId}/attachments`,Buffer.from('Output app fixture attachment'),{'content-type':'application/octet-stream','x-ponderosa-filename':'output.txt','x-ponderosa-media-type':'text/plain'}));
  f.ok(await f.api('POST',`/api/branches/engine/agents/${app.agentId}/messages`,{text:'Reply from this output app',attachmentIds:[asset.id],idempotencyKey:randomUUID()}));
  await until(async()=>{const detail=f.ok(await f.api('GET',`/api/branches/engine/agents/${app.agentId}`));return detail.runs.some(run=>!previous.includes(run.id)&&['completed','failed','interrupted'].includes(run.status))&&detail.messages.some(message=>message.text==='OUTPUT_APP_REPLY');},'output app controlled reply');
  const final=f.ok(await f.api('GET',`/api/branches/engine/agents/${app.agentId}`));
  assert.ok(final.messages.some(message=>message.text==='OUTPUT_APP_REPLY'));
  assert.ok(f.turns.some(turn=>turn.agentId===app.agentId));
 });
});

test('deleting the speaker disables Assistant without automatic recreation and malformed role/schedule inputs leave it intact',async t=>{
 await withFixture(t,async f=>{
  const status=f.ok(await f.api('POST','/api/branches/assistant',{enabled:true})),app=status.app;
  for(const body of [{enabled:'yes'},{enabled:true,speaker:'yes'},{enabled:true,extra:'scope'}])assert.equal((await f.api('PUT',`/api/branches/output-apps/${app.agentId}`,body)).status,409);
  for(const everyMs of [0,1000,60000.5])assert.equal((await f.api('PUT',`/api/branches/output-apps/${app.agentId}/schedule`,{expectedVersionId:app.versionId,expectedSettingsRevision:app.settingsRevision,automatic:true,everyMs})).status,409);
  assert.equal(f.ok(await f.api('GET','/api/branches/assistant')).app.agentId,app.agentId);
  const preview=f.ok(await f.api('POST',`/api/branches/engine/projects/${app.projectId}/agent-deletions/preview`,{rootAgentIds:[app.agentId]}));
  f.ok(await f.api('POST',`/api/branches/engine/projects/${app.projectId}/agent-deletions/commit`,{rootAgentIds:[app.agentId],previewHash:preview.previewHash}));
  assert.equal(f.ok(await f.api('GET','/api/branches/assistant')).enabled,false);
  await f.reopen();assert.equal(f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).enabled,false);
 });
});

test('a retry pins the original Assistant import payload even if workspace model defaults change',async()=>{
 const {OutputAgentApps}=await import('../../apps/server/dist/output-agent-apps.js');
 let preferences={engineDefaults:{codex:{model:'original',effort:'medium'}}};const attempts=[];
 const workspace={cursor:()=>0,getPreferences:()=>preferences,updatePreferences:patch=>(preferences={...preferences,...patch})};
 const branches={create:()=>({id:'owned-branch',createdAt:'2026-10-29T00:00:00.000Z'})};
 const importer={validateAgent(){},async importAgent(project,chat,pkg,mapping,key){attempts.push({pkg,mapping,key});throw Error('Controlled interrupted import');}};
 const create=()=>new OutputAgentApps({},branches,workspace,async()=>({id:'chat',projectId:'project'}),importer,
  async()=>({engine:'codex',model:preferences.engineDefaults.codex.model}));
 await assert.rejects(create().initialize(true),/Controlled interrupted/);
 preferences.engineDefaults.codex.model='changed';
 await assert.rejects(create().initialize(true),/Controlled interrupted/);
 assert.deepEqual(attempts[1],attempts[0],'retry must not change the tracked import hash/key or silently adopt new defaults');
});

// Public-client regressions are authored for the later consolidated run.
test('public Branches client uses only encoded HTTP routes, stable mutation keys and visible errors',async()=>{
 const {BranchesClient,BranchesHttpError}=await import('../../packages/core/dist/branches-client.js');const calls=[];
 const client=new BranchesClient('http://fixture.invalid',async(url,init)=>{calls.push({url:String(url),init});return new Response(JSON.stringify({error:'Exact conflict'}),{status:409,headers:{'content-type':'application/json'}});});
 await assert.rejects(client.invoke('workflow/one','state','stable-key'),error=>error instanceof BranchesHttpError&&error.status===409&&error.message==='Exact conflict');
 assert.equal(calls.length,1,'Mutations are never automatically retried');assert.equal(calls[0].url,'http://fixture.invalid/api/branches/workflow%2Fone/executions');assert.deepEqual(JSON.parse(calls[0].init.body),{input:'state',occurrenceKey:'stable-key'});
});

test("public state example creates its Branch and runs its graph through HTTP",{timeout:30000},async t=>{
 await withFixture(t,async f=>{
  const {BranchesClient}=await import("../../packages/core/dist/branches-client.js");
  const {createStateApplication}=await import("../../examples/branches-capabilities/state.ts");
  const client=new BranchesClient(await f.listen()),input={directory:f.root,commandKey:randomUUID()};
  const app=await createStateApplication(client,input),again=await createStateApplication(client,input);
  assert.equal(again.workflow.id,app.workflow.id,"deployment retry reuses its Branch");
  const execution=await app.start("synthetic input","state-example");
  const result=await until(async()=>{const detail=await client.state(execution.id);return detail.execution.state==="completed"&&detail;},"state example completion",20000);
  assert.equal(result.execution.state,"completed");
  const state=await app.read(execution.id);
  assert.deepEqual([...state.values.observations].sort(),[2,3]);
  assert.equal(state.values.total,5);
  assert.deepEqual(state.values.summary,{maximum:3,total:5});
  assert.equal(state.revision,3);
  // Only effect-free Script/control checkpoints are selected; no uncertain Agent effect is replayed.
  const checkpoints=await client.checkpoints(app.workflow.id,execution.id);
  const selected=checkpoints.find(checkpoint=>checkpoint.restoreSupported&&checkpoint.eligibility==="script_control_frontier");
  assert.ok(selected,"expected a supported Script/control checkpoint");
  const selection={checkpointId:selected.id,expectedHash:selected.contentHash,commandKey:"state-rewind"};
  const restored=await client.rewind(app.workflow.id,execution.id,"historical",selection);
  assert.equal((await client.rewind(app.workflow.id,execution.id,"historical",selection)).id,restored.id);
  await until(async()=>{const detail=await client.state(restored.id);return detail.execution.state==="completed"&&detail;},"restored state completion",20000);
  const restoredState=await app.read(restored.id);
  assert.deepEqual(restoredState.values,state.values);assert.equal(restoredState.revision,state.revision);
  assert.deepEqual((await app.read(execution.id)).values,state.values);
 });
});

test("public research example uses explicitly owned Agents and reaches human review",{timeout:30000},async t=>{
 await withFixture(t,async f=>{
  const create=async name=>{
   const owner=f.ok(await f.api("POST","/api/branches",{name,idempotencyKey:randomUUID()}));
   const chat=f.ok(await f.api("POST",`/api/branches/${owner.id}/chats`,{label:name,defaultEngine:"codex"},{"idempotency-key":randomUUID()}));
   const agent=f.ok(await f.api("POST",`/api/branches/engine/projects/${chat.projectId}/agents`,{title:name,engine:"codex",conversationId:chat.id,idempotencyKey:randomUUID()}));
   return {owner,agent};
  };
  const research=await create("Synthetic researcher"),parent=await create("Synthetic critic");
  const {BranchesClient}=await import("../../packages/core/dist/branches-client.js");
  const {createReviewApplication}=await import("../../examples/branches-capabilities/application.ts");
  const client=new BranchesClient(await f.listen());
  const input={researchBranchId:research.owner.id,researchVersionId:research.owner.versionId,parentBranchId:parent.owner.id,parentVersionId:parent.owner.versionId,researcherId:research.agent.id,criticId:parent.agent.id,commandKey:randomUUID()};
  await assert.rejects(createReviewApplication(client,{...input,researcherId:parent.agent.id,commandKey:randomUUID()}),/Persistent Agents must belong to a persistent Chat in this Branch/);
  const app=await createReviewApplication(client,input),again=await createReviewApplication(client,input);
  assert.equal(again.subgraph.id,app.subgraph.id);assert.equal(again.workflow.id,app.workflow.id);
  const execution=await app.start("Synthetic question","review-example");
  const gate=await until(async()=>{const snapshot=await app.inspect(execution.id);return snapshot.actions.items.find(item=>item.kind==="gate")?.gate;},"human review gate",20000);
  await app.resolve(execution.id,gate.id,{commandKey:"approve",expectedRevision:gate.revision,decision:"approve",output:"Synthetic approved answer"});
  const done=await until(async()=>{const detail=await client.state(execution.id);return detail.execution.state==="completed"&&detail;},"review completion",20000);
  assert.equal(done.execution.state,"completed");
 });
});

test('public Branches SSE client preserves chunked UTF-8, CR/LF boundaries, reset and exact cursor while closing on return',async()=>{
 const {BranchesClient}=await import('../../packages/core/dist/branches-client.js');const bytes=new TextEncoder().encode(': heartbeat\r\nevent: agent_status\r\nid: 7\r\ndata: {"reset":true,"label":"é"}\r\n\r\nevent: event\nid: 8\ndata: {"event":{"executionId":"exact-run","text":"chunk"}}\n\n');
 let canceled=false,request,requestedUrl;
 const client=new BranchesClient('http://fixture.invalid',async(url,init)=>{requestedUrl=String(url);request=init;return new Response(new ReadableStream({start(controller){for(const byte of bytes)controller.enqueue(Uint8Array.of(byte));},cancel(){canceled=true;}}),{headers:{'content-type':'text/event-stream'}});});
 const stream=client.streamAgent('agent/one',{lastEventId:'6'}),first=(await stream.next()).value,second=(await stream.next()).value;
 assert.equal(requestedUrl,'http://fixture.invalid/api/branches/engine/agents/agent%2Fone/stream');assert.equal(request.headers['last-event-id'],'6');assert.deepEqual(first,{event:'agent_status',id:'7',data:{reset:true,label:'é'}});assert.equal(second.id,'8');assert.equal(second.data.event.executionId,'exact-run');await stream.return();assert.equal(canceled,true);
});

test('Output saves a 730-day interval through the public API and refuses unsafe dates without changing it',async t=>{
 let store;await withFixture(t,async f=>{
  const {BranchStore,CoordinationV3Store}=await import('@ponderosa/agents'),branches=new BranchStore(store.sqlite,new CoordinationV3Store(store.sqlite));
  const initial=f.ok(await f.api('GET','/api/branches/assistant')).app,url=`/api/branches/output-apps/${initial.agentId}`;
  const read=async()=>f.ok(await f.api('GET',url)),before=await read(),everyMs=730*86400000,turns=f.turns.length,started=Date.now();
  const saved=f.ok(await f.api('PUT',url+'/schedule',{expectedVersionId:before.versionId,expectedSettingsRevision:before.settingsRevision,automatic:true,everyMs}));
  assert.equal(saved.everyMs,everyMs);assert.equal(saved.schedule.everyMs,everyMs);assert.equal(saved.automatic,true);
  const trigger=branches.trigger(saved.branchId);assert.equal(trigger.sourceConfig.everyMs,everyMs);assert.equal(trigger.nextFireAt,trigger.sourceConfig.startsAt);
  assert.ok(Date.parse(trigger.nextFireAt)>=started+everyMs&&Date.parse(trigger.nextFireAt)<=Date.now()+everyMs);
  assert.deepEqual((await read()).schedule,saved.schedule);assert.equal(branches.triggers.listTriggerOccurrences(trigger.id).length,0);
  for(const [invalid,reason] of [[1000,/at least 1 minute/],[60000.5,/Invalid schedule settings/],[Number.MAX_SAFE_INTEGER+1,/Invalid schedule settings/],[Number.MAX_SAFE_INTEGER,/outside the supported range/]]){
   const response=await f.api('PUT',url+'/schedule',{expectedVersionId:saved.versionId,expectedSettingsRevision:saved.settingsRevision,automatic:true,everyMs:invalid});
   assert.equal(response.status,409);assert.match(response.body.error,reason);
   const retained=await read();assert.equal(retained.versionId,saved.versionId);assert.equal(retained.settingsRevision,saved.settingsRevision);assert.deepEqual(retained.schedule,saved.schedule);
   assert.deepEqual(branches.trigger(saved.branchId),trigger,'Invalid interval cannot mutate the saved trigger');
  }
  assert.equal(branches.triggers.listTriggerOccurrences(trigger.id).length,0);assert.equal(f.turns.length,turns);
  await f.reopen();assert.deepEqual((await read()).schedule,saved.schedule);
  const reopened=new BranchStore(store.sqlite,new CoordinationV3Store(store.sqlite));
  assert.deepEqual(reopened.trigger(saved.branchId),trigger);assert.equal(reopened.triggers.listTriggerOccurrences(trigger.id).length,0);
  assert.equal(f.turns.length,turns,'Restart must not turn a future schedule into provider work');
 },{storeFactory:dir=>(store=new AgentStore(dir))});
});

test('output settings reject same-version trigger drift and a fresh snapshot can save the intended schedule',async t=>withFixture(t,async f=>{
 const app=f.ok(await f.api('GET','/api/branches/assistant')).app;assert.ok(app);
 const trigger=f.ok(await f.api('GET',`/api/branches/${app.branchId}/trigger`));
 f.ok(await f.api('PATCH',`/api/branches/${app.branchId}/trigger`,{enabled:false,reviewedTrigger:trigger}));
 const current=f.ok(await f.api('GET',`/api/branches/output-apps/${app.agentId}`));assert.equal(current.versionId,app.versionId);assert.notEqual(current.settingsRevision,app.settingsRevision);
 const request={expectedVersionId:app.versionId,expectedSettingsRevision:app.settingsRevision,automatic:true,everyMs:600000};
 assert.equal((await f.api('PUT',`/api/branches/output-apps/${app.agentId}/schedule`,request)).status,409);
 assert.equal(f.ok(await f.api('GET',`/api/branches/${app.branchId}/trigger`)).enabled,false);
 const saved=f.ok(await f.api('PUT',`/api/branches/output-apps/${app.agentId}/schedule`,{...request,expectedSettingsRevision:current.settingsRevision}));assert.equal(saved.automatic,true);
}));

// Exercise the same standalone settings endpoint used by /apps/:id and /assistant.
for(const [kind,sourceConfig] of [
 ['manual',undefined],
 ['schedule',{scheduleKind:'interval',everyMs:120000,startsAt:'2099-01-01T00:00:00.000Z',whenRunning:'queue_all'}],
 ['schedule',{scheduleKind:'cron',expression:'15 9 * * 1-5',timezone:'America/New_York',whenRunning:'run_latest'}],
 ['schedule',{scheduleKind:'once',at:'2099-01-01T00:00:00.000Z'}],
 ['webhook',{}],
 ['filesystem',{include:['**/*.txt'],exclude:['private/**'],quietMs:500,maxWindowMs:5000}],
])test(`output automatic control preserves ${kind}/${sourceConfig?.scheduleKind??'event'} and enables ordinary disabled workflows`,async t=>{
 let store;await withFixture(t,async f=>{
  const app=f.ok(await f.api('GET','/api/branches/assistant')).app;
  const {BranchStore,CoordinationV3Store}=await import('@ponderosa/agents'),branches=new BranchStore(store.sqlite,new CoordinationV3Store(store.sqlite));
  const definition=branches.version(app.branchId,app.versionId).definition,bindings=branches.localConfiguration(app.branchId);
  const deploy={chatId:'',branchId:app.branchId,expectedVersionId:app.versionId,idempotencyKey:randomUUID(),definition:{...definition,trigger:kind==='manual'?{kind}:{kind,configRef:'source'}},bindings:{...bindings,directories:{...bindings.directories,workspace:f.root},triggers:sourceConfig?{source:{sourceConfig,enabled:true}}:{}}};
  if(sourceConfig?.scheduleKind==='once'){
   assert.match((await f.api('POST','/api/branches/preview',deploy)).body.error,/Start manually or a recurring schedule/);
   assert.match((await f.api('POST','/api/branches/deploy',deploy)).body.error,/Start manually or a recurring schedule/);
   const legacy=branches.deploy(deploy,undefined,{sourceConfig,nextFireAt:sourceConfig.at});
   const original=branches.trigger(app.branchId);
   const equivalent={...deploy,idempotencyKey:randomUUID(),expectedVersionId:legacy.versionId,
    bindings:{...deploy.bindings,triggers:{source:{enabled:true,sourceConfig:{...sourceConfig,at:'2098-12-31T19:00:00.000-05:00'}}}}};
   f.ok(await f.api('POST','/api/branches/deploy',equivalent));
   assert.equal(branches.trigger(app.branchId).nextFireAt,original.nextFireAt);
   assert.equal(branches.trigger(app.branchId).id,original.id);
  }else f.ok(await f.api('POST','/api/branches/deploy',deploy));
  const url=`/api/branches/output-apps/${app.agentId}`,read=async()=>f.ok(await f.api('GET',url));
  const save=async(automatic,extra={})=>{const current=await read();return f.api('PUT',url+'/schedule',{expectedVersionId:current.versionId,expectedSettingsRevision:current.settingsRevision,automatic,...extra});};
  const before=await read(),original=branches.trigger(app.branchId),versionId=before.versionId,bindingRevisionId=before.bindingRevisionId;
  assert.equal(before.triggerKind,kind);assert.equal(before.everyMs,sourceConfig?.scheduleKind==='interval'?sourceConfig.everyMs:undefined);
  if(kind==='schedule')assert.deepEqual(before.schedule,original.sourceConfig);else assert.equal(before.schedule,undefined);
  f.ok(await save(false));assert.equal((await read()).automatic,false);
  if(original){assert.deepEqual(branches.trigger(app.branchId).sourceConfig,original.sourceConfig);assert.equal(branches.trigger(app.branchId).nextFireAt,original.nextFireAt);}
  assert.equal((await read()).versionId,versionId);assert.equal((await read()).bindingRevisionId,bindingRevisionId);
  f.ok(await f.api('PUT',`/api/branches/${app.branchId}/availability`,{enabled:false}));
  const disabled=await read();assert.equal(disabled.automatic,false);
  if(kind==='manual'){
   assert.equal((await save(true)).status,409,'A manual workflow needs an explicitly selected interval');
   f.ok(await save(true,{everyMs:180000}));assert.equal((await read()).everyMs,180000);assert.equal((await read()).triggerKind,'schedule');
   assert.equal(branches.trigger(app.branchId).sourceConfig.whenRunning,'update_current');
  }else{
   f.ok(await save(true));const enabled=await read();assert.equal(enabled.versionId,versionId);assert.equal(enabled.bindingRevisionId,bindingRevisionId);
   assert.deepEqual(branches.trigger(app.branchId).sourceConfig,original.sourceConfig);assert.equal(branches.trigger(app.branchId).id,original.id);
   if(kind!=='schedule')assert.equal((await save(false,{everyMs:600000})).status,409,'An event source cannot acquire a timer');
  }
  assert.equal(branches.getBranch(app.branchId).enabled,true);assert.equal((await read()).automatic,true);
  // Availability drift is covered by the same optimistic settings snapshot.
  assert.equal((await f.api('PUT',url+'/schedule',{expectedVersionId:disabled.versionId,expectedSettingsRevision:disabled.settingsRevision,automatic:false})).status,409);
  assert.equal((await read()).automatic,true);
  store.sqlite.prepare('UPDATE branches SET deleting=1 WHERE id=?').run(app.branchId);
  assert.equal((await f.api('PUT',url+'/schedule',{expectedVersionId:versionId,expectedSettingsRevision:before.settingsRevision,automatic:true})).status,409);
  store.sqlite.prepare('UPDATE branches SET deleting=0 WHERE id=?').run(app.branchId);
 },{storeFactory:dir=>(store=new AgentStore(dir))});
});

test('output pause preserves an elapsed one-time schedule; resume refuses to invent another occurrence',async t=>{
 let store;await withFixture(t,async f=>{
  const app=f.ok(await f.api('GET','/api/branches/assistant')).app;
  const {BranchStore,CoordinationV3Store}=await import('@ponderosa/agents'),branches=new BranchStore(store.sqlite,new CoordinationV3Store(store.sqlite)),trigger=branches.trigger(app.branchId);
  const config={scheduleKind:'once',at:'2000-01-01T00:00:00.000Z'};
  branches.triggers.updateTriggerDefinition(trigger.id,{sourceConfig:config,nextFireAt:null,enabled:false});
  const url=`/api/branches/output-apps/${app.agentId}`,current=()=>f.api('GET',url).then(f.ok);
  const save=async automatic=>{const snapshot=await current();return f.api('PUT',url+'/schedule',{expectedVersionId:snapshot.versionId,expectedSettingsRevision:snapshot.settingsRevision,automatic});};
  f.ok(await save(false));assert.deepEqual(branches.trigger(app.branchId).sourceConfig,config);assert.equal(branches.trigger(app.branchId).nextFireAt,undefined);
  const refused=await save(true);assert.equal(refused.status,409);assert.match(refused.body.error,/one-time schedule must be in the future/);assert.equal(branches.trigger(app.branchId).enabled,false);
  assert.deepEqual(branches.trigger(app.branchId).sourceConfig,config);
 },{storeFactory:dir=>(store=new AgentStore(dir))});
});

test('output automatic enable rolls back trigger changes if ordinary workflow availability fails',async t=>{
 let store;await withFixture(t,async f=>{
  const app=f.ok(await f.api('GET','/api/branches/assistant')).app,url=`/api/branches/output-apps/${app.agentId}`;
  const trigger=f.ok(await f.api('GET',`/api/branches/${app.branchId}/trigger`));
  f.ok(await f.api('PATCH',`/api/branches/${app.branchId}/trigger`,{enabled:false,reviewedTrigger:trigger}));
  f.ok(await f.api('PUT',`/api/branches/${app.branchId}/availability`,{enabled:false}));
  const before=f.ok(await f.api('GET',url)),paused=f.ok(await f.api('GET',`/api/branches/${app.branchId}/trigger`));
  store.sqlite.exec("CREATE TEMP TRIGGER refuse_output_enable BEFORE UPDATE OF enabled ON branches WHEN NEW.enabled=1 BEGIN SELECT RAISE(ABORT,'Controlled availability failure'); END");
  const refused=await f.api('PUT',url+'/schedule',{expectedVersionId:before.versionId,expectedSettingsRevision:before.settingsRevision,automatic:true});
  assert.equal(refused.status,409);assert.match(refused.body.error,/Controlled availability failure/);
  assert.deepEqual(f.ok(await f.api('GET',`/api/branches/${app.branchId}/trigger`)),paused);assert.equal(f.ok(await f.api('GET',url)).settingsRevision,before.settingsRevision);
  store.sqlite.exec('DROP TRIGGER refuse_output_enable');
 },{storeFactory:dir=>(store=new AgentStore(dir))});
});

test('Output model saves compare the original full runtime settings without changing identity or history on conflict',async t=>{
 await withFixture(t,async f=>{
  const app=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
  const path='/api/branches/engine/agents/'+app.agentId;
  const history=f.ok(await f.api('GET',path)).messages;
  assert.equal(app.runtimeSettings.activeEngine,app.engine);assert.equal(app.runtimeSettings.model,app.model??null);
  const changedModel=app.model==='fixture'?null:'fixture';
  f.ok(await f.api('PATCH',path,{model:changedModel,expectedRuntimeSettings:app.runtimeSettings}));
  const current=f.ok(await f.api('GET','/api/branches/output-apps/'+app.agentId));
  const stale=await f.api('PATCH',path,{model:app.model??null,expectedRuntimeSettings:app.runtimeSettings});
  assert.equal(stale.status,409);assert.match(stale.body.error,/Model settings changed/);
  assert.equal(f.ok(await f.api('GET',path)).agent.model??null,changedModel);
  assert.deepEqual(f.ok(await f.api('GET',path)).messages,history);
  assert.equal((await f.api('PATCH',path,{model:null,expectedRuntimeSettings:{...current.runtimeSettings,extra:true}})).status,400);
  f.ok(await f.api('PATCH',path,{model:null,expectedRuntimeSettings:current.runtimeSettings}));
  assert.equal(f.ok(await f.api('GET','/api/branches/output-apps/'+app.agentId)).runtimeSettings.model,null);
 });
});

test('malformed workflow import diagnostic does not reveal file contents', async t=>{
 await withFixture(t,async f=>{
  const malformed='{"token":"SYNTHETIC_SECRET_NOT_FOR_OUTPUT",\n"definition": }';
  const response=await f.api('POST','/api/branches/import-preview',malformed,{'content-type':'application/json'});
  assert.equal(response.status,400);assert.match(response.body.error,/Could not parse the workflow JSON/);
  assert.doesNotMatch(JSON.stringify(response.body),/SYNTHETIC_SECRET_NOT_FOR_OUTPUT/);
  const empty=await f.api('POST','/api/branches/import-preview','',{'content-type':'application/json'});
  assert.equal(empty.status,400);assert.match(empty.body.error,/workflow file is empty/i);
  const unsupported=await f.api('POST','/api/branches/import-preview','{"__proto__":{"secret":"SYNTHETIC_SECRET_NOT_FOR_OUTPUT"}}',{'content-type':'application/json'});
  assert.equal(unsupported.status,400);assert.match(unsupported.body.error,/unsupported object keys/);assert.doesNotMatch(JSON.stringify(unsupported.body),/SYNTHETIC_SECRET_NOT_FOR_OUTPUT/);
  const media=await f.api('POST','/api/branches/import-preview','data',{'content-type':'application/x-unknown'});
  assert.equal(media.status,415,'unrelated Fastify errors keep their existing status');
  const oversized=await f.api('POST','/api/branches/import-preview','{}',{'content-type':'application/json','content-length':String(AGENT_PACKAGE_MAX_BYTES+AGENT_PACKAGE_METADATA_MAX_BYTES+2)});
  assert.equal(oversized.status,413,'oversized requests keep their existing status');
 });
});


test('Output schedule response remains bound to its own commit across another edit during source refresh',async t=>{
 const {BranchTriggerSourceService}=await import('../../apps/server/dist/branch-trigger-service.js');
 await withFixture(t,async f=>{
  const app=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app,url='/api/branches/output-apps/'+app.agentId;
  let release,reached,paused=false;const gate=new Promise(resolve=>release=resolve),entered=new Promise(resolve=>reached=resolve);
  const original=BranchTriggerSourceService.prototype.applyDefinitionChange;
  t.mock.method(BranchTriggerSourceService.prototype,'applyDefinitionChange',async function(previous,next){
   if(!paused&&next?.branchId===app.branchId){paused=true;reached();await gate;}
   return original.call(this,previous,next);
  });
  const first=f.api('PUT',url+'/schedule',{expectedVersionId:app.versionId,expectedSettingsRevision:app.settingsRevision,automatic:false});
  try{
   await entered;
   const own=f.ok(await f.api('GET',url));assert.equal(own.automatic,false);
   const other=f.ok(await f.api('PUT',url+'/schedule',{expectedVersionId:own.versionId,expectedSettingsRevision:own.settingsRevision,automatic:true}));
   assert.equal(other.automatic,true);release();
   const response=f.ok(await first);assert.equal(response.automatic,false);assert.equal(response.settingsRevision,own.settingsRevision);
   const current=f.ok(await f.api('GET',url));assert.equal(current.automatic,true);assert.equal(current.settingsRevision,other.settingsRevision);
   assert.equal((await f.api('PUT',url+'/schedule',{expectedVersionId:response.versionId,expectedSettingsRevision:response.settingsRevision,automatic:false})).status,409,'The first editor cannot overwrite the second editor with its committed baseline');
  }finally{release();await first;}
 });
});

test('public Branch example streams live Agent output',{timeout:45000},async t=>{
 const {BranchesClient}=await import('../../packages/core/dist/branches-client.js');
 const {createReviewApplication}=await import('../../examples/branches-capabilities/application.ts');
 let criticId;
 await withFixture(t,async f=>{
  const create=async name=>{
   const owner=f.ok(await f.api('POST','/api/branches',{name,idempotencyKey:randomUUID()}));
   const chat=f.ok(await f.api('POST',`/api/branches/${owner.id}/chats`,{label:name,defaultEngine:'codex'},{'idempotency-key':randomUUID()}));
   const agent=f.ok(await f.api('POST',`/api/branches/engine/projects/${chat.projectId}/agents`,{title:name,engine:'codex',conversationId:chat.id,idempotencyKey:randomUUID()}));
   return {owner,agent};
  };
  const research=await create('Synthetic researcher'),parent=await create('Synthetic critic');criticId=parent.agent.id;
  const client=new BranchesClient(await f.listen());
  const unrelatedChat=await f.createChat('Synthetic unrelated product'),unrelated=await f.createIdleAgent(unrelatedChat,'Other product');
  await assert.rejects(client.streamAgent(unrelated.id).next(),error=>error.status===404&&error.message==='Resource is unavailable in this product');
  await assert.rejects(client.fullOutput(unrelated.id,1),error=>error.status===404&&error.message==='Resource is unavailable in this product');
  const app=await createReviewApplication(client,{researchBranchId:research.owner.id,researchVersionId:research.owner.versionId,parentBranchId:parent.owner.id,parentVersionId:parent.owner.versionId,researcherId:research.agent.id,criticId,commandKey:'q11-stream'});
  const execution=await app.start('Synthetic streaming question','q11-stream-run');
  const live=await until(async()=>{const d=await client.state(execution.id);return d.liveOutputs?.find(x=>x.agentId===criticId);},'live critic output',20000);
  const session=await until(()=>f.sessions.get(criticId),'controlled critic session',10000);
  await assert.rejects(client.fullOutput(criticId,99999999),error=>error.status===404&&error.message==='run output segment not found');
  await assert.rejects(app.stream(execution.id,criticId,randomUUID()).next(),/Output is not current/);
  const stream=app.stream(execution.id,criticId,live.runId);
  const observed=[];
  try{
   const first=await Promise.race([stream.next(),delay(10000,undefined,{ref:false}).then(()=>{throw Error("Timed out waiting for initial SSE output");})]);
   assert.equal(first.done,false);observed.push(first.value);
   assert.match(JSON.stringify(first.value),/Ordinary fixture execution output/);
   let next=stream.next();
   session.events.push({type:"text",delta:"Q11 first live chunk"});
   session.events.push({type:"text",delta:"Q11 second live chunk"});
   const deadline=Date.now()+10000;
   while(Date.now()<deadline && !JSON.stringify(observed).includes('Q11 second live chunk')){
    const item=await Promise.race([next,delay(10000,undefined,{ref:false}).then(()=>{throw Error('Timed out waiting for SSE output');})]);
    assert.equal(item.done,false);observed.push(item.value);
    if(!JSON.stringify(observed).includes('Q11 second live chunk'))next=stream.next();
   }
   const text=JSON.stringify(observed);
   assert.match(text,/Q11 first live chunk/);assert.match(text,/Q11 second live chunk/);
   assert.ok(text.indexOf('Q11 first live chunk')<text.indexOf('Q11 second live chunk'));
   const response=await session.tool('ponderosa_update_request',{text:'Controlled critic result'});
   assert.equal(response.success,true,response.text);session.finish();
   const segment=await until(async()=>{const detail=await client.agent(criticId);return detail.runOutput.find(item=>item.text.includes('Q11 first live chunk'));},'saved output segment',10000);
   const full=await client.fullOutput(criticId,segment.seq);
   assert.match(full.text,/Q11 first live chunk/);
  } finally { await stream.return(); }
  console.log(JSON.stringify({transport:'loopback HTTP SSE',source:'controlled Agent Run',events:observed.map(item=>({event:item.event,id:item.id,type:item.data?.event?.type,text:item.data?.event?.text??item.data?.event?.delta})),wrongRunRefused:true,fullOutputRetrieved:true}));
 },{providerRunPlan:({agentId})=>agentId===criticId?{hold:true}:undefined});
});

test('public Branch workspace stream delivers graph checkpoints and replays missed events after reconnect',{timeout:45000},async t=>{
 await withFixture(t,async f=>{
  const {BranchesClient}=await import('../../packages/core/dist/branches-client.js');
  const {createStateApplication}=await import('../../examples/branches-capabilities/state.ts');
  const client=new BranchesClient(await f.listen());
  const app=await createStateApplication(client,{directory:f.root,commandKey:randomUUID()});
  const open=async(lastEventId,stopAfterFirst=false)=>{
   const abort=new AbortController(),stream=client.streamWorkspace({lastEventId,signal:abort.signal}),events=[];
   const status=await stream.next();assert.equal(status.done,false);assert.equal(status.value.event,'workspace_status');
   const pumping=(async()=>{
    try{for await(const message of stream){
     if(message.event==='message'&&message.data?.event?.type==='branch_checkpoint'&&message.data.event.branchId===app.workflow.id){
      events.push(message);if(stopAfterFirst){abort.abort();break;}
     }
    }}catch(error){if(error.name!=='AbortError'&&error.code!=='ABORT_ERR')throw error;}
   })();
   return {events,status:status.value,async close(){abort.abort();await pumping;await stream.return().catch(error=>{if(error.name!=='AbortError'&&error.code!=='ABORT_ERR')throw error;});}};
  };
  let first,replay;
  try{
   first=await open(undefined,true);
   const execution=await app.start('synthetic input','public-state-stream-reconnect');
   await until(()=>first.events.length===1,'first Branch checkpoint through the public workspace stream',5000);
   await first.close();
   const delivered=first.events[0];assert.ok(delivered.id);assert.equal(delivered.data.event.executionId,execution.id);
   await until(async()=>{const detail=await client.state(execution.id);return detail.execution.state==='completed'&&detail;},'streamed state graph completion',20000);
   const state=await app.read(execution.id);
   assert.deepEqual([...state.values.observations].sort(),[2,3]);assert.equal(state.values.total,5);assert.deepEqual(state.values.summary,{maximum:3,total:5});assert.equal(state.revision,3);
   replay=await open(delivered.id);
   assert.equal(replay.status.data.reset,false,'ordinary reconnect replays the exact cursor');
   const settledUpdates=()=>[...first.events,...replay.events].filter(message=>message.data.event.kind==='step_settled').map(message=>message.data.event.evidence.result.stateUpdate).filter(Boolean);
   await until(()=>settledUpdates().length===3&&replay.events.some(message=>message.data.event.kind==='completed'),'all state updates and completion after public cursor reconnect',5000);
   await replay.close();
   const updates=settledUpdates();
   assert.deepEqual(updates.map(update=>update.revision),[1,2,3],'actual streamed settlement revisions are complete and ordered');
   assert.deepEqual(updates.flatMap(update=>update.updates.observations??[]).sort(),[2,3]);
   assert.equal(updates.reduce((total,update)=>total+(update.updates.total??0),0),5);
   assert.deepEqual(updates.find(update=>update.updates.summary)?.updates.summary,{maximum:3,total:5});
   const ids=replay.events.map(message=>Number(message.id));
   assert.ok(ids.every((id,index)=>Number.isSafeInteger(id)&&id>Number(delivered.id)&&(index===0||id>ids[index-1])),'replay cursor strictly advances past the last delivered event');
   assert.ok(replay.events.every(message=>message.data.event.executionId===execution.id));
   assert.equal(new Set(replay.events.map(message=>message.data.event.checkpointId)).size,replay.events.length,'reconnect does not duplicate checkpoint delivery');
   assert.deepEqual((await app.read(execution.id)).values,state.values);
   assert.equal((await client.executions(app.workflow.id)).length,1,'read/reconnect never starts another execution');
   assert.equal(f.turns.length,0,'the maintained numeric graph uses no provider');
  }finally{await replay?.close();await first?.close();}
 });
});

test('public Agent-result checkpoints retain actual bound Chat ownership across modern Branch rewind',{timeout:45000},async t=>{
 let store;const roots=[];t.after(()=>t.diagnostic(JSON.stringify({nativeRoots:roots})));
 await withFixture(t,async f=>{
  const {BranchesClient}=await import('../../packages/core/dist/branches-client.js');
  const owner=await branch(f,'Modern Agent checkpoint'),created=await chat(f,owner);
  const worker=f.ok(await f.api('POST',`/api/branches/engine/projects/${created.projectId}/agents`,{title:'Bound worker',engine:'codex',conversationId:created.id,idempotencyKey:randomUUID()}));
  assert.equal(store.sqlite.prepare('SELECT chat_id FROM branches WHERE id=?').get(owner.id).chat_id,'','public Branch has no legacy single-Chat pointer');
  assert.equal(store.getConversation(created.id).branchId,owner.id);
  f.plans.set(worker.id,[{hold:true}]);
  let client=new BranchesClient(await f.listen());const retained='Actual retained MCP result';
  const definition={schema:'ponderosa.branch.v1',name:'Actual Agent then review',trigger:{kind:'manual'},entry:'work',steps:[{id:'work',kind:'agent',target:{kind:'persistent_agent',ref:'worker'},instructions:'Return the retained synthetic evidence.'},{id:'review',kind:'human_gate',prompt:'Review the retained result.',editable:true}],controls:[],edges:[{id:'review-result',from:'work',to:'review',on:'success'}],policy:{maxConcurrentExecutions:2,failure:{action:'stop'}}};
  const workflow=await client.deploy({chatId:'',branchId:owner.id,expectedVersionId:owner.versionId,idempotencyKey:randomUUID(),definition,bindings:{agents:{worker:worker.id},directories:{}}});
  const original=await client.invoke(workflow.id,'Synthetic retained question','actual-mcp-checkpoint');
  const session=await until(()=>f.sessions.get(worker.id),'actual held provider session');
  await until(()=>f.turns.length===1,'actual admitted provider input');
  const beforeCompletion=await client.checkpoints(workflow.id,original.id),boundary=Math.max(0,...beforeCompletion.map(checkpoint=>checkpoint.id));
  const response=await session.tool('ponderosa_update_request',{text:retained});assert.equal(response.success,true,response.text);session.finish();
  const gate=await until(async()=>(await client.actions(original.id)).items.find(item=>item.kind==='gate')?.gate,'review after actual MCP handoff',10000);
  assert.equal(gate.proposal,retained);
  const selected=await until(async()=>{const latest=(await client.checkpoints(workflow.id,original.id))[0];return latest?.id>boundary&&latest;},'saved checkpoint AFTER actual Agent completion',10000);
  assert.equal(selected.restoreSupported,true,'a real modern-Chat Agent result must be eligible, rather than falling back to a pre-Agent checkpoint');
  const saved=store.sqlite.prepare('SELECT snapshot_json FROM branch_unit_snapshots WHERE id=?').get(selected.id).snapshot_json;
  const sourceFact=JSON.parse(saved);assert.ok(sourceFact.hostDependencies.requests.some(item=>item.row.recipient_agent_id===worker.id&&item.row.state==='completed'));
  assert.ok(sourceFact.selected.sealedResults.some(item=>JSON.parse(item.result_json).output===retained),'the selected cut contains the completed Agent result');
  await client.resolveGate(gate.id,{commandKey:'original-choice',expectedRevision:gate.revision,decision:'approve',output:'Edited retained answer'});
  await until(async()=>(await client.state(original.id)).execution.state==='completed','original completion');
  await f.settled(worker.id,[],'/api/branches/engine');
  // Graph restoration requires quiescent original runtimes. This explicit fixture
  // product shutdown/startup prepares that existing boundary without canceling
  // completed work or editing its retained Request, history or snapshot.
  await f.shutdownProduct();assert.equal(session.isAlive(),false,'product shutdown drains the original controlled provider root');
  await f.restartAfterProductShutdown();client=new BranchesClient(await f.listen());
  const selection={checkpointId:selected.id,expectedHash:selected.contentHash};
  const sameBranch=await chat(f,owner),other=await branch(f,'Foreign checkpoint owner'),foreign=await chat(f,other);
  const assertHeld=async(change,restore,label)=>{
   const before=(await client.executions(workflow.id)).length;
   try{
    change();const current=(await client.checkpoints(workflow.id,original.id)).find(checkpoint=>checkpoint.id===selected.id);
    assert.equal(current.contentHash,selected.contentHash,'ownership negative keeps the original hash');assert.equal(current.restoreSupported,false,label);
    await assert.rejects(client.rewind(workflow.id,original.id,'historical',{...selection,commandKey:'held-'+label}),error=>error.status===409);
    assert.equal((await client.executions(workflow.id)).length,before,'refusal creates no execution');assert.equal(f.turns.length,1,'refusal dispatches no provider input');
    assert.equal(store.sqlite.prepare('SELECT snapshot_json FROM branch_unit_snapshots WHERE id=?').get(selected.id).snapshot_json,saved,'negative never rewrites the frozen cut');
   }finally{restore();}
   assert.equal((await client.checkpoints(workflow.id,original.id)).find(checkpoint=>checkpoint.id===selected.id).restoreSupported,true,'restoring exact current ownership restores eligibility');
  };
  await assertHeld(()=>store.sqlite.prepare('UPDATE agents SET project_id=?,conversation_id=? WHERE id=?').run(sameBranch.projectId,sameBranch.id,worker.id),()=>store.sqlite.prepare('UPDATE agents SET project_id=?,conversation_id=? WHERE id=?').run(created.projectId,created.id,worker.id),'same-Branch-other-Chat');
  await assertHeld(()=>store.sqlite.prepare('UPDATE conversations SET branch_id=? WHERE id=?').run(other.id,created.id),()=>store.sqlite.prepare('UPDATE conversations SET branch_id=? WHERE id=?').run(owner.id,created.id),'foreign-Branch');
  await assertHeld(()=>store.sqlite.prepare('UPDATE agents SET project_id=? WHERE id=?').run(foreign.projectId,worker.id),()=>store.sqlite.prepare('UPDATE agents SET project_id=? WHERE id=?').run(created.projectId,worker.id),'foreign-Project');
  await assertHeld(()=>store.sqlite.prepare('UPDATE agents SET deleted_at=? WHERE id=?').run(new Date().toISOString(),worker.id),()=>store.sqlite.prepare('UPDATE agents SET deleted_at=NULL WHERE id=?').run(worker.id),'deleted-owner');
  const review=await client.reviewHostGraph(workflow.id,original.id,selection),command={...selection,commandKey:'restore-actual-result',graphReview:{reviewHash:review.reviewHash,reconcileEffects:true}};
  const resumed=await client.rewind(workflow.id,original.id,'historical',command);assert.notEqual(resumed.id,original.id);
  assert.equal((await client.rewind(workflow.id,original.id,'historical',command)).id,resumed.id,'lost response reconciles the same continuation');
  const resumedGate=await until(async()=>(await client.actions(resumed.id)).items.find(item=>item.kind==='gate')?.gate,'review from retained Agent result');
  assert.notEqual(resumedGate.id,gate.id);assert.equal(resumedGate.proposal,retained);assert.equal(f.turns.length,1,'completed Agent result is not replayed');
  await client.resolveGate(resumedGate.id,{commandKey:'fresh-choice',expectedRevision:resumedGate.revision,decision:'approve',output:'Edited retained answer'});
  await until(async()=>(await client.state(resumed.id)).execution.state==='completed','restored review completion');
  assert.equal((await client.result(original.id)).output,'Edited retained answer');assert.equal((await client.result(resumed.id)).output,'Edited retained answer');assert.equal(f.turns.length,1);
  const replacement=f.ok(await f.api('POST',`/api/branches/engine/projects/${created.projectId}/agents`,{title:'Different bound worker',engine:'codex',conversationId:created.id,idempotencyKey:randomUUID()}));
  await client.deploy({chatId:'',branchId:workflow.id,expectedVersionId:workflow.versionId,idempotencyKey:randomUUID(),definition,bindings:{agents:{worker:replacement.id},directories:{}}});
  const beforeRebind=(await client.executions(workflow.id)).length;
  await assert.rejects(client.rewind(workflow.id,original.id,'historical',{...selection,commandKey:'stale-binding',graphReview:command.graphReview}),error=>error.status===409);
  assert.equal((await client.executions(workflow.id)).length,beforeRebind);assert.equal(f.turns.length,1);assert.equal(store.sqlite.prepare('SELECT snapshot_json FROM branch_unit_snapshots WHERE id=?').get(selected.id).snapshot_json,saved);
 },{storeFactory:dir=>(store=new AgentStore(dir)),onProviderSession:session=>roots.push(session.processIdentity),providerRunPlan:()=>{throw Error('Unexpected replay of completed Agent work');}});
});

const speakerWorkflow=async(f,pauseOnSpeakerRemoval,automatic=true)=>{
 const owner=await branch(f,'Speaker workflow'),owned=await chat(f,owner);
 const agent=f.ok(await f.api('POST',`/api/branches/engine/projects/${owned.projectId}/agents`,{title:'Speaker candidate',engine:'codex',conversationId:owned.id,idempotencyKey:randomUUID()}));
 const definition={schema:'ponderosa.branch.v1',name:owner.name,trigger:{kind:'schedule',configRef:'timer'},entry:'worker',steps:[{id:'worker',kind:'agent',target:{kind:'persistent_agent',ref:'worker'},instructions:'Controlled future check',requireUserCommunication:false}],controls:[],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'},...(pauseOnSpeakerRemoval===undefined?{}:{pauseOnSpeakerRemoval})}};
 f.ok(await f.api('POST','/api/branches/deploy',{chatId:'',branchId:owner.id,expectedVersionId:'',idempotencyKey:randomUUID(),definition,bindings:{agents:{worker:agent.id},directories:{},triggers:{timer:{enabled:automatic,sourceConfig:{scheduleKind:'interval',everyMs:600000,startsAt:'2099-01-01T00:00:00.000Z',whenRunning:'run_latest'}}}}}));
 f.ok(await f.api('PUT',`/api/branches/output-apps/${agent.id}`,{enabled:true}));
 return {owner,owned,agent,definition,trigger:()=>f.api('GET',`/api/branches/${owner.id}/trigger`).then(f.ok)};
};
test('Workflow session recovery preserves the same manual Request after an automatic handoff failure and cancellation', {timeout:60000}, async t=>{
 let store,native,failPreparations=2,holdAdmission=false;
 const claim=CoordinationV3Store.prototype.leaseNextRun;
 const peek=CoordinationV3Store.prototype.peekNextRunnable;
 CoordinationV3Store.prototype.peekNextRunnable=function(options){
  return holdAdmission?undefined:peek.call(this,options);
 };
 CoordinationV3Store.prototype.leaseNextRun=function(options){
  if(holdAdmission)return undefined;
  const lease=claim.call(this,options);
  const handoff=lease?.activations.find(item=>item.kind==='context_rollover_handoff'&&item.payload.settingsTransition);
  if(handoff&&failPreparations>0){
   failPreparations--;
   handoff.payload.dispatch.effort=handoff.payload.settingsTransition.effort?'':'medium';
  }
  return lease;
 };
 try{
  await withFixture(t,async f=>{
   f.ok(await f.api('POST','/api/branches/assistant',{enabled:false}));
   const {owner,agent,trigger}=await speakerWorkflow(f,undefined);
   const turns=async()=>(await native.requests()).filter(row=>row.method==='turn/start');
   const detail=id=>f.api('GET',`/api/branch-executions/${id}`).then(f.ok);
   const status=id=>f.api('GET',`/api/branch-executions/${id}/operations`).then(f.ok);
   const failedHandoffs=()=>store.sqlite.prepare(`SELECT rollover.id,rollover.state,r.id run_id,r.started_at,r.prompt_injection_state,r.status,rollover.last_error
     FROM context_rollovers rollover JOIN activation_sources source ON source.source_kind='context_rollover' AND source.source_id=rollover.id
     JOIN scheduler_run_activations attached ON attached.activation_id=source.activation_id
     JOIN scheduler_runs r ON r.id=attached.run_id WHERE rollover.agent_id=? AND rollover.state='failed'
     ORDER BY rollover.cycle_number`).all(agent.id);
   const readSubmitted=activation=>store.sqlite.prepare(`SELECT i.run_id FROM scheduler_prompt_injections i,json_each(i.activation_ids_json) member
     WHERE member.value=? AND i.submitted_at IS NOT NULL`).all(activation);
   f.ok(await f.api('POST',`/api/branches/engine/agents/${agent.id}/messages`,{text:'Seed the saved session.',effort:'',idempotencyKey:randomUUID()}));
   const source=await until(async()=>(await turns())[0],'accepted source turn');
   assert.equal(source.params.effort,undefined);
   await native.sendTool('ponderosa_message',{text:'Seed completed.'});
   await f.settled(agent.id,[],'/api/branches/engine');
   const accepted=store.acceptedProviderSessionInput(agent.id).sourceManifest.normalRuntimeContract;
   assert.equal(accepted.effort,undefined);
   f.ok(await f.api('PATCH',`/api/branches/engine/agents/${agent.id}`,{model:'fixture-next'}));

   const timer=await trigger(),tick=new Date(Date.now()-1000).toISOString();
   store.sqlite.prepare('UPDATE trigger_definitions SET next_fire_at=? WHERE id=?').run(tick,timer.id);
   const automatic=await until(()=>store.sqlite.prepare("SELECT id FROM branch_executions WHERE branch_id=? AND admission_source='automatic'").get(owner.id),'automatic execution');
   await until(()=>failedHandoffs().length===1,'automatic handoff preparation failure');
   const failure=failedHandoffs()[0];
   assert.match(failure.last_error,/handoff contract is incompatible/);
   assert.equal(failure.started_at,null);
   assert.equal(failure.prompt_injection_state,'not_injected');
   assert.equal((await turns()).length,1);
   f.ok(await f.api('POST',`/api/branch-executions/${automatic.id}/cancel`,{}));
   assert.equal((await detail(automatic.id)).execution.state,'canceled');

   const manual=f.ok(await f.api('POST',`/api/branches/${owner.id}/executions`,{occurrenceKey:'manual-7-06-27',input:'The original 7:06:27 PM manual input'}));
   const wait=await until(async()=>{
    const wait=(await status(manual.id)).agentWaits[0];
    return wait?.state==='context_blocked'&&wait;
   },'manual recovery action');
   assert.equal(failedHandoffs().length,2,'the canceled automatic attempt no longer owns admission');
   assert.equal((await turns()).length,1,'neither task reached the provider');
   assert.ok(wait.contextRetryActivationId);assert.ok(wait.contextRetryKey);
   const manualFailure=failedHandoffs().find(row=>row.id===wait.contextRetryKey);
   const db=store.sqlite,stamp=new Date().toISOString();
   db.prepare(`INSERT INTO provider_operation_outbox(run_id,operation,idempotency_key,payload_json,state,available_at,created_at,updated_at,dead_lettered_at)
    VALUES(?,'interrupt','held-fixture-cleanup','{}','failed',?,?,?,?)`).run(manualFailure.run_id,stamp,stamp,stamp,stamp);
   assert.equal((await status(manual.id)).agentWaits[0].contextRetryActivationId,undefined,'unsettled cleanup hides retry');
   db.prepare("UPDATE provider_operation_outbox SET state='completed' WHERE idempotency_key='held-fixture-cleanup'").run();
   assert.equal((await status(manual.id)).agentWaits[0].contextRetryActivationId,wait.contextRetryActivationId);
   const match={requestId:wait.requestId,activationId:wait.contextRetryActivationId,expectedHold:wait.contextRetryKey};
   // The Run once route accepts text. Bind a managed attachment through the
   // scheduler's existing activation contract to exercise exact retry delivery.
   const asset=f.ok(await f.api('POST',`/api/branches/engine/agents/${agent.id}/attachments`,Buffer.from('Workflow recovery attachment'),{
    'content-type':'application/octet-stream','x-ponderosa-filename':'recovery.txt','x-ponderosa-media-type':'text/plain',
   }));
   const assets=new AssetStore(f.dataDir);
   try{
    const file=assets.authoritativeRuntimeAttachment(agent.projectId,agent.id,asset.id);
    assert.ok(file);
    store.sqlite.prepare("UPDATE agent_activations SET payload_json=json_set(payload_json,'$.dispatch',json(?)) WHERE id=?")
     .run(JSON.stringify({attachments:[{id:asset.id,name:asset.name,mediaType:asset.mediaType,
      localPath:file.localPath,size:file.byteLength,sha256:file.contentHash}]}),match.activationId);
   }finally{assets.close();}
   const savedInput=()=>store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(match.activationId).payload_json;
   const originalInput=savedInput();
   const payload={...match,expectedRevision:(await detail(manual.id)).execution.revision,commandKey:'retry-original-manual'};
   const retryPath=`/api/branch-executions/${manual.id}/steps/${wait.stepExecutionId}/retry-context`;

   holdAdmission=true;
   assert.equal((await f.api('POST',retryPath,{...payload,expectedHold:'old-handoff',commandKey:'stale-hold'})).status,409);
   // Drop the first response at the client, then reopen before delivery.
   const dropped=await f.app.inject({method:'POST',url:retryPath,payload});
   assert.equal(dropped.statusCode,200,dropped.body);
   const checking=await status(manual.id);
   assert.equal(checking.agentWaits[0].label,'Checking session',JSON.stringify(checking));
   assert.equal((await f.api('POST',retryPath,{...payload,commandKey:'another-click'})).status,409);
   await f.reopen();
   assert.equal((await f.api('POST',retryPath,payload)).status,200);
   assert.deepEqual(readSubmitted(match.activationId),[]);
   holdAdmission=false;

   const old=await until(async()=>(await turns())[1],'old-session handoff');
   assert.equal(old.params.threadId,source.params.threadId);
   assert.equal(old.params.model,source.params.model);
   assert.equal(old.params.effort,undefined);
   assert.doesNotMatch(JSON.stringify(old),/original 7:06:27 PM manual input|recovery\.txt/);
   assert.equal((await status(manual.id)).agentWaits[0].label,'Restoring session');
   await native.sendAnswer('Saved session checked. Prior context is ready to transfer.');
   const confirmation=await until(async()=>(await turns())[2],'replacement confirmation');
   assert.notEqual(confirmation.params.threadId,source.params.threadId);
   assert.equal(confirmation.params.model,'fixture-next');
   assert.doesNotMatch(JSON.stringify(confirmation),/original 7:06:27 PM manual input|recovery\.txt/);
   await native.sendAnswer('Replacement session confirmed.');
   const task=await until(async()=>(await turns())[3],'original manual delivery');
   assert.match(JSON.stringify(task),/original 7:06:27 PM manual input/);
   await native.sendTool('ponderosa_update_request',{kind:'completed',text:'Manual workflow finished.'});
   await until(async()=>(await detail(manual.id)).execution.state==='completed','canonical manual result');
   assert.equal((await f.api('POST',retryPath,payload)).status,200,'lost response replays even after the revision changes');
   const submitted=readSubmitted(match.activationId);
   assert.equal(submitted.length,1);
   assert.equal(savedInput(),originalInput);
   const manifest=JSON.parse(store.sqlite.prepare('SELECT source_manifest_json FROM provider_inputs WHERE scheduler_run_id=?').get(submitted[0].run_id).source_manifest_json);
   assert.deepEqual(manifest.inputFiles.map(file=>[file.id,file.source]),[[asset.id,{kind:'activation',id:match.activationId}]]);
   assert.equal((await detail(manual.id)).attempts[0].requestId,match.requestId);
   assert.equal((await detail(automatic.id)).execution.state,'canceled');
   assert.equal(failedHandoffs().length,2,'the earlier failures remain in history');
   assert.equal((await turns()).length,4);

   failPreparations=1;
   f.ok(await f.api('PATCH',`/api/branches/engine/agents/${agent.id}`,{model:'fixture'}));
   const later=f.ok(await f.api('POST',`/api/branches/${owner.id}/executions`,{occurrenceKey:'cancel-racing-recovery',input:'Canceled recovery input'}));
   const held=await until(async()=>{
    const wait=(await status(later.id)).agentWaits[0];
    return wait?.contextRetryActivationId&&wait;
   },'retryable handoff for cancellation race');
   const cancelPath=`/api/branch-executions/${later.id}/cancel`;
   const retryLaterPath=`/api/branch-executions/${later.id}/steps/${held.stepExecutionId}/retry-context`;
   const retryLater={requestId:held.requestId,activationId:held.contextRetryActivationId,
    expectedRevision:(await detail(later.id)).execution.revision,expectedHold:held.contextRetryKey,commandKey:'cancel-race'};
   holdAdmission=true;
   const [retryResponse,cancelResponse]=await Promise.all([f.api('POST',retryLaterPath,retryLater),f.api('POST',cancelPath,{})]);
   assert.ok([200,409].includes(retryResponse.status));
   assert.equal(cancelResponse.status,200);
   assert.equal((await f.api('POST',retryLaterPath,{...retryLater,commandKey:'post-cancel'})).status,409);
   const coordination=new CoordinationV3Store(store.sqlite);
   assert.throws(()=>coordination.updateRequest({requestId:held.requestId,updateId:'late-result',
    kind:'completed',actor:{kind:'agent',id:agent.id},payload:{text:'Stale result'}}));
   assert.equal((await detail(later.id)).execution.state,'canceled');
   assert.deepEqual(readSubmitted(held.contextRetryActivationId),[]);
   holdAdmission=false;

   const next=f.ok(await f.api('POST',`/api/branches/${owner.id}/executions`,{occurrenceKey:'after-cancel-race',input:'Fresh manual input'}));
   const nextHandoff=await until(async()=>(await turns())[4],'later Run once is admitted').catch(async error=>{
    t.diagnostic(JSON.stringify({status:await status(next.id),failed:failedHandoffs(),
     rollovers:store.sqlite.prepare('SELECT id,state,last_error,old_provider_session_id FROM context_rollovers').all()}));
    throw error;
   });
   assert.match(JSON.stringify(nextHandoff),/continuation handoff/i);
   assert.doesNotMatch(JSON.stringify(nextHandoff),/Canceled recovery input|Fresh manual input/);
   await native.sendAnswer('Context checked after cancellation.');
   await until(async()=>(await turns())[5],'later replacement confirmation');
   await native.sendAnswer('Later replacement confirmed.');
   const freshTask=await until(async()=>(await turns())[6],'later Run once task');
   assert.match(JSON.stringify(freshTask),/Fresh manual input/);
   await native.sendTool('ponderosa_update_request',{kind:'completed',text:'Later workflow finished.'});
   await until(async()=>(await detail(next.id)).execution.state==='completed','later workflow settles');
   assert.equal((await detail(later.id)).execution.state,'canceled');
  },{storeFactory:dir=>(store=new AgentStore(dir)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
 }finally{
  CoordinationV3Store.prototype.leaseNextRun=claim;
  CoordinationV3Store.prototype.peekNextRunnable=peek;
 }
});

for(const coupling of [undefined,false,true])test(`speaker replacement preserves workflow settings unless developer coupling is ${coupling}`,async t=>withFixture(t,async f=>{
 f.ok(await f.api('POST','/api/branches/assistant',{enabled:false}));
 const previous=await speakerWorkflow(f,coupling),next=await speakerWorkflow(f);
 f.ok(await f.api('PUT',`/api/branches/output-apps/${previous.agent.id}`,{enabled:true,speaker:true}));
 const before=await previous.trigger(),nextBefore=await next.trigger();
 assert.equal(f.ok(await f.api('GET',`/api/branches/output-apps/${previous.agent.id}`)).pauseOnSpeakerRemoval,coupling===true);
 assert.equal((await f.api('PUT',`/api/branches/output-apps/${next.agent.id}`,{enabled:true,speaker:true})).status,409,'one global speaker');
 assert.equal((await f.api('POST','/api/branches/assistant/speaker',{agentId:next.agent.id,expectedSpeakerId:null})).status,409,'stale reviewed role is rejected');
 const core=await f.createChat('Foreign role'),foreign=await f.createAgent(core,'Foreign owner');
 assert.equal((await f.api('POST','/api/branches/assistant/speaker',{agentId:foreign.id,expectedSpeakerId:previous.agent.id})).status,409,'Core Agent cannot own output role');
 assert.deepEqual(await previous.trigger(),before,'rejected moves preserve the old workflow');
 const moved=f.ok(await f.api('POST','/api/branches/assistant/speaker',{agentId:next.agent.id,expectedSpeakerId:previous.agent.id}));
 assert.equal(moved.app.agentId,next.agent.id);
 assert.equal(f.ok(await f.api('GET',`/api/branches/output-apps/${previous.agent.id}`)).speaker,false);
 const after=await previous.trigger();assert.deepEqual(after,coupling===true&&before.enabled?{...before,enabled:false,updatedAt:after.updatedAt}:before);
 assert.deepEqual(await next.trigger(),nextBefore,'a role move never enables or reschedules the new workflow');
 assert.equal(f.ok(await f.api('GET',`/api/branches/${previous.owner.id}`)).enabled,true);
 await f.reopen();assert.equal(f.ok(await f.api('GET','/api/branches/assistant')).app.agentId,next.agent.id);
 assert.deepEqual(await previous.trigger(),after);
 f.ok(await f.api('POST','/api/branches/assistant',{enabled:false}));
 const disabled=await next.trigger();assert.deepEqual(disabled,{...nextBefore,enabled:false,updatedAt:disabled.updatedAt},'explicit Assistant disable still pauses automatic intake');
}));

for(const coupling of [undefined,true])test(`speaker replacement leaves an already disabled workflow disabled (coupling ${coupling})`,async t=>withFixture(t,async f=>{
 f.ok(await f.api('POST','/api/branches/assistant',{enabled:false}));
 const previous=await speakerWorkflow(f,coupling,false),next=await speakerWorkflow(f,undefined,false);
 f.ok(await f.api('PUT',`/api/branches/output-apps/${previous.agent.id}`,{enabled:true,speaker:true}));
 f.ok(await f.api('PUT',`/api/branches/${previous.owner.id}/availability`,{enabled:false}));
 const before=await previous.trigger(),nextBefore=await next.trigger();
 f.ok(await f.api('POST','/api/branches/assistant/speaker',{agentId:next.agent.id,expectedSpeakerId:previous.agent.id}));
 assert.deepEqual(await previous.trigger(),before);assert.deepEqual(await next.trigger(),nextBefore);
 assert.equal(f.ok(await f.api('GET',`/api/branches/${previous.owner.id}`)).enabled,false);
}));

for(const removal of ['speaker','output','import'])for(const coupling of [undefined,true])test(`${removal} role removal respects developer workflow coupling ${coupling}`,async t=>{
 let store;
 await withFixture(t,async f=>{
  f.ok(await f.api('POST','/api/branches/assistant',{enabled:false}));
  const previous=await speakerWorkflow(f,coupling);
  f.ok(await f.api('PUT',`/api/branches/output-apps/${previous.agent.id}`,{enabled:true,speaker:true}));
  const before=await previous.trigger();
  if(removal==='import'){
   const {OutputAgentApps}=await import('../../apps/server/dist/output-agent-apps.js');
   const {BranchStore,CoordinationV3Store}=await import('../../packages/agents/dist/index.js');
   let preferences={outputApps:{agentIds:[previous.agent.id],speakerAgentId:previous.agent.id,initialized:true}};
   const owner=new OutputAgentApps(store,new BranchStore(store.sqlite,new CoordinationV3Store(store.sqlite)),{cursor:()=>0,getPreferences:()=>preferences,updatePreferences:patch=>(preferences={...preferences,...patch})},()=>{throw Error('Unexpected chat creation');},{},async()=>({engine:'codex',model:'fixture'}));
   const mapping={worker:previous.agent.id},review=owner.reviewImport([{ref:'worker',output:true,speaker:false}],'exact-package',true,mapping);
   owner.claimImport(review.id,'exact-package','import-operation');
   owner.finalizeImport(review.id,'exact-package','import-operation',mapping);
   assert.equal(owner.status().enabled,false);
  }else{
   f.ok(await f.api('PUT',`/api/branches/output-apps/${previous.agent.id}`,{enabled:removal==='speaker',speaker:false}));
   assert.equal(f.ok(await f.api('GET','/api/branches/assistant')).enabled,false);
  }
  const after=await previous.trigger();assert.deepEqual(after,coupling===true?{...before,enabled:false,updatedAt:after.updatedAt}:before);
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir))});
});

test('developer speaker coupling is validated and survives portable workflow export and installation',async t=>withFixture(t,async f=>{
 f.ok(await f.api('POST','/api/branches/assistant',{enabled:false}));
 const previous=await speakerWorkflow(f,true),portable=f.ok(await f.api('GET',`/api/branches/${previous.owner.id}/package?mode=template`));
 assert.equal(portable.definition.policy.pauseOnSpeakerRemoval,true);
 const plan=f.ok(await f.api('POST','/api/branches/install-preview',{package:portable,bindings:{agents:{},directories:{workspace:f.root},engines:{codex:'codex'}}}));
 const installed=f.ok(await f.api('POST',`/api/branches/installations/${plan.id}/confirm`,{}));assert.equal(installed.state,'completed',installed.error);
 const exported=f.ok(await f.api('GET',`/api/branches/${installed.branchId}/package?mode=template`));assert.equal(exported.definition.policy.pauseOnSpeakerRemoval,true);
 const {validateBranchDefinition}=await import('../../packages/agents/dist/index.js');
 for(const invalid of ['true',1,null,{}])assert.throws(()=>validateBranchDefinition({...previous.definition,policy:{...previous.definition.policy,pauseOnSpeakerRemoval:invalid}}),/pauseOnSpeakerRemoval must be a boolean/);
}));

for(const coupling of [undefined,true])test(`failed speaker move preserves role authority and workflow cadence (coupling ${coupling})`,async t=>withFixture(t,async f=>{
 f.ok(await f.api('POST','/api/branches/assistant',{enabled:false}));
 const previous=await speakerWorkflow(f,coupling),next=await speakerWorkflow(f);
 f.ok(await f.api('PUT',`/api/branches/output-apps/${previous.agent.id}`,{enabled:true,speaker:true}));
 const before=await previous.trigger(),nextBefore=await next.trigger(),update=WorkspaceStore.prototype.updatePreferences;
 WorkspaceStore.prototype.updatePreferences=function(patch){if(patch.outputApps?.speakerAgentId===next.agent.id)throw Error('Controlled role journal rejection');return update.call(this,patch);};
 try{
  const failure=await f.api('POST','/api/branches/assistant/speaker',{agentId:next.agent.id,expectedSpeakerId:previous.agent.id});
  assert.equal(failure.status,409);assert.match(failure.body.error,/Controlled role journal rejection/);
 }finally{WorkspaceStore.prototype.updatePreferences=update;}
 assert.equal(f.ok(await f.api('GET','/api/branches/assistant')).app.agentId,previous.agent.id);
 assert.equal(f.ok(await f.api('GET',`/api/branches/output-apps/${next.agent.id}`)).speaker,false);
 const after=await previous.trigger();assert.deepEqual(after,coupling===true?{...before,updatedAt:after.updatedAt}:before);
 assert.deepEqual(await next.trigger(),nextBefore);
}));

test('a scheduled Branch exposes the exact pending tool approval and future turns use saved grants and revocations', {timeout:30000}, async t=>{
 let phase='default', store;
 const opened=[];
 await withFixture(t,async f=>{
  const route='/api/workspace/capabilities/tool-approvals';
  const rule={server:'chunking',tool:'store'};
  const workflow=await branch(f,'Scheduled connector fixture');
  const owned=await chat(f,workflow);
  const agent=f.ok(await f.api('POST',`/api/branches/engine/projects/${owned.projectId}/agents`,{
   title:'Tool worker',engine:'codex',conversationId:owned.id,idempotencyKey:randomUUID()
  }));
  const runs=`/api/branches/${workflow.id}/executions`;
  const scheduled=()=>{
   const definition={schema:'ponderosa.branch.v1',name:workflow.name,entry:'worker',controls:[],edges:[],
    trigger:{kind:'schedule',configRef:'timer'},
    steps:[{id:'worker',kind:'agent',target:{kind:'persistent_agent',ref:'worker'},instructions:'Use the controlled connector'}],
    policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}};
   return {chatId:'',branchId:workflow.id,idempotencyKey:randomUUID(),definition,
    bindings:{agents:{worker:agent.id},directories:{},triggers:{timer:{enabled:true,
     sourceConfig:{scheduleKind:'interval',everyMs:60_000,startsAt:new Date(Date.now()+1000).toISOString()}}}}};
  };
  const waitForRun=async(n)=>until(async()=>{
   const list=f.ok(await f.api('GET',runs));return list.length===n&&list[0];
  },`scheduled Run ${n}`);
  const read=async(run,suffix='')=>f.ok(await f.api('GET',`/api/branch-executions/${run.id}${suffix}`));
  const waitComplete=run=>until(async()=>{const detail=await read(run);return detail.execution.state==='completed'&&detail},'recorded result');
  const first=f.ok(await f.api('POST','/api/branches/deploy',{...scheduled(),expectedVersionId:''}));
  const defaultRun=await waitForRun(1);
  assert.equal(defaultRun.admissionSource,'automatic');
  await waitComplete(defaultRun);
  assert.deepEqual(opened.at(-1),[]);
  assert.deepEqual(f.ok(await f.api('PUT',route,{...rule,allow:true})),{scope:'installation',rules:[rule]});
  await f.reopen();
  assert.deepEqual(f.ok(await f.api('GET','/api/branches/engine/workspace/capabilities/tool-approvals')).rules,[rule]);
  phase='always';
  const second=f.ok(await f.api('POST','/api/branches/deploy',{...scheduled(),expectedVersionId:first.versionId}));
  await waitComplete(await waitForRun(2));
  assert.deepEqual(opened.at(-1),[rule]);
  phase='revoked';
  assert.deepEqual(f.ok(await f.api('PUT',route,{...rule,allow:false})).rules,[]);
  f.ok(await f.api('POST','/api/branches/deploy',{...scheduled(),expectedVersionId:second.versionId}));
  const held=await waitForRun(3);
  const action=await until(async()=>(await read(held,'/actions')).items.find(item=>item.kind==='decision'),'exact approval');
  const detail=await read(held);
  assert.deepEqual(action.stepExecutionIds,[detail.steps[0].id]);
  assert.equal(action.decision.runtimeAction.approval,true);
  assert.deepEqual(opened.at(-1),[]);
  assert.equal(store.sqlite.prepare("SELECT COUNT(*) AS n FROM scheduler_runs WHERE agent_id=?").get(agent.id).n,3);
  const decisionRoute=`/api/branches/engine/decisions/${action.decision.id}`;
  assert.equal(f.ok(await f.api('GET',decisionRoute+'/action')).serverName,'chunking');
  f.ok(await f.api('POST',decisionRoute+'/respond',{optionId:'submit',content:{}}));
  await waitComplete(held);
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir)),
  onProviderOpen:options=>opened.push(options.connectedToolApprovals),
  providerRunPlan:()=>({run:async session=>{
   if(phase==='revoked'){
    const approval=await session.elicit({mode:'form',serverName:'chunking',message:'Approve the fixture write?',
     requestedSchema:{type:'object',properties:{}}});
    assert.equal(approval.action,'accept');
   }
   const result=await session.tool('ponderosa_update_request',{text:'controlled result'});
   assert.equal(result.success,true,result.text);
  }})});
});

for (const fault of ['healthy', 'none', 'before_packet', 'after_packet_restart', 'submission_uncertain',
 'progress_only', 'unwitnessed_final', 'required_communication', 'state_not_json', 'state_wrong_schema', 'state_valid', 'long_10001', 'long_14999', 'over_inline_limit', 'native_codex_final', 'native_codex_commentary_then_final', 'native_codex_wrong_turn']) {
 const stateReview=fault.startsWith('state_');
 const invalidState=stateReview&&fault!=='state_valid';
 const temporaryResult = fault==='state_wrong_schema'?'{"board":100}':fault==='state_valid'?'{"board":["reviewed"]}':
  fault==='long_10001'?'x'.repeat(10001):fault==='long_14999'?'x'.repeat(14999):
  fault==='over_inline_limit'?'x'.repeat(15000):'Lifecycle test complete.';
 const nativeCodex=fault.startsWith('native_codex');
 const wrongNativeTurn=fault==='native_codex_wrong_turn';
 const checkNativeCustody=fault==='native_codex_final';
 const needsReview=stateReview||['submission_uncertain','progress_only','unwitnessed_final','required_communication','over_inline_limit'].includes(fault)||wrongNativeTurn;
 test(`temporary Branch result-only recovery (${fault})`, {timeout:40000}, async t => {
  let store, native, prior, allowRecovery = !checkNativeCustody && !['before_packet','after_packet_restart','submission_uncertain'].includes(fault);
  const turns = [];
  const providerTurnCount = async () => nativeCodex
   ? (await native.requests()).filter(row=>row.method==='turn/start').length
   : turns.length;
  const recover = BranchStore.prototype.recoverExactResult;
  t.mock.method(BranchStore.prototype,'recoverExactResult',function(...args) {
   if(allowRecovery)return recover.call(this,...args);
  });
  const complete = CoordinationV3Store.prototype.completeRun;
  t.mock.method(CoordinationV3Store.prototype,'completeRun',function(runId,...args) {
   const result = complete.call(this,runId,...args);
   if(nativeCodex||allowRecovery||prior)return result;
   const db=store.sqlite;
   const report=db.prepare(`SELECT id,payload_json FROM agent_activations
     WHERE json_extract(payload_json,'$.resultRepair.sourceRunId')=?`).get(runId);
   if(!report)return result;
   const original=JSON.parse(report.payload_json);
   // Recreate the historical lease in one local turn. The real scheduler now
   // excludes the repair, including when another activation is ready.
   assert.equal(this.peekNextRunnable(),undefined);
   db.prepare('UPDATE agent_activations SET payload_json=? WHERE id=?').run(JSON.stringify({requestId:original.requestId}),report.id);
   const lease=this.leaseNextRun({workerId:'historic-report-worker'});
   assert.equal(lease.activations[0].id,report.id);
   prior={...lease,reportId:report.id,sourceRunId:runId,requestId:original.requestId};
   if(fault!=='before_packet'){
    this.markRunStarted(lease.runId,lease.fencingToken);
    this.preparePromptInjection({...lease,prompt:'Historical report compilation'});
    this.recordProviderInput({executionId:lease.runId,schedulerRunId:lease.runId,fencingToken:lease.fencingToken,
     agentId:lease.agentId,projectId:lease.projectId,prompt:'Historical provider report packet',
     sourceManifest:{schemaVersion:3,conversationId:lease.scopeKey.slice('conversation:'.length),activationIds:[report.id],
      sources:[{kind:'activation',ref:report.id,delivery:'submitted'}]}});
   }
   db.prepare('UPDATE agent_activations SET payload_json=? WHERE id=?').run(report.payload_json,report.id);
   assert.throws(()=>this.preparePromptInjection({...lease,prompt:'Would replay original work'}),/cannot prepare a provider turn/);
   assert.throws(()=>this.markPromptSubmitted(lease),/cannot prepare a provider turn/);
   assert.equal(this.failRun({...lease,workerId:'historic-report-worker',sameRunResumable:false,retryDelayMs:0}),'retry');
   if(fault==='submission_uncertain'){
    // The terminal Run says not injected, but this is contradictory dispatch evidence.
    db.prepare('UPDATE scheduler_prompt_injections SET submitted_at=updated_at WHERE id=?').run(lease.injectionId);
   }
   return result;
  });
  await withFixture(t, async f => {
   const post = async (url, body) => f.ok(await f.api('POST', url, body));
   const owner = await branch(f,'Synthetic Lifecycle Test');
   const worker = {schema:'ponderosa.agent-package.v1',mode:'template',kind:'agent',
    exportedAt:new Date().toISOString(),sourceLabel:'Worker',rootRef:'root',
    agents:[{ref:'root',title:'Lifecycle Test Agent',engine:'codex',
     managementPermissions:{allowAutomaticDescendantDeletion:false,allowAutomaticDescendantReorganization:false}}]};
   await post('/api/branches/deploy',{branchId:owner.id,chatId:'',expectedVersionId:'',idempotencyKey:randomUUID(),
    definition:{schema:'ponderosa.branch.v1',name:owner.name,trigger:{kind:'manual'},entry:'work',
     ...(stateReview?{state:{board:{initial:[],reducer:'append'}}}:{}),
     templates:{worker},steps:[{id:'work',kind:'agent',target:{kind:'ephemeral_agent',templateRef:'worker'},
      ...(stateReview?{stateWrites:['board']}:{}),
      ...(fault==='required_communication'?{requireUserCommunication:true}:{}),
      instructions:'Return the exact fixture response.'}],controls:[],edges:[],
     policy:{maxConcurrentExecutions:1,maxEphemeralAgents:1,failure:fault==='required_communication'
       ?{action:'retry',maxAttempts:2,delayMs:0}:{action:'stop'}}},
    bindings:{agents:{},directories:{},engines:{codex:'codex'}}});
   const execution = await post(`/api/branches/${owner.id}/executions`,{input:'Lifecycle test',occurrenceKey:randomUUID()});
   if(nativeCodex){
    const turn=await until(async()=> (await native.requests()).find(row=>row.method==='turn/start'),'native Codex Branch turn');
    if(fault==='native_codex_commentary_then_final'){
     await native.sendPartialAnswer('Checking the original work.',turn.params.threadId);
     await until(()=>store.sqlite.prepare("SELECT 1 FROM events WHERE type='text' AND instr(json_extract(payload_json,'$.delta'),?)>0")
      .get('Checking the original work.'),'native commentary arrives before the final snapshot');
    }
    if(wrongNativeTurn){
     const foreignText='Unrelated native final must not be saved.';
     await native.sendAnswer(foreignText,turn.params.threadId,{commentary:temporaryResult});
     const injection=await until(()=>store.sqlite.prepare("SELECT run_id FROM scheduler_prompt_injections WHERE provider_turn_id='foreign-accepted-turn' AND state='acknowledged'").get(),'acknowledged native turn');
     await until(()=>store.sqlite.prepare("SELECT 1 FROM events WHERE type='text' AND instr(json_extract(payload_json,'$.delta'),?)>0").get(temporaryResult),'accepted native commentary after the unrelated terminal');
     assert.equal(store.sqlite.prepare('SELECT terminal_at FROM scheduler_runs WHERE id=?').get(injection.run_id).terminal_at,null);
     assert.equal(store.sqlite.prepare("SELECT 1 FROM events WHERE type IN ('text','agent_output') AND instr(payload_json,?)>0").get(foreignText),undefined);
     await native.finishAcceptedTurn(turn.params.threadId);
    }else{
     await native.sendAnswer(temporaryResult,turn.params.threadId);
     const {payload_json}=await until(()=>store.sqlite.prepare("SELECT payload_json FROM events WHERE type='agent_output'").get(),'rendered Work log receipt');
     const raw=store.sqlite.prepare("SELECT 1 FROM events WHERE type='text' AND json_extract(payload_json,'$.delta')=?")
       .get(temporaryResult+'\n\n');
     assert.ok(raw,'native adapter added Work log separators');
     assert.equal(JSON.parse(payload_json).text.includes('Checking the original work.'),fault==='native_codex_commentary_then_final');
    }
   }
   const url = `/api/branch-executions/${execution.id}`;
   const read = async () => f.ok(await f.api('GET',url));
   if (checkNativeCustody || wrongNativeTurn) {
    await until(async()=> (await read()).execution.effectiveStatus==='needs_attention','held native report');
    await f.reopen();
    const detail = await read();
    const db = store.sqlite;
    const candidate = () => new BranchStore(db,new CoordinationV3Store(db)).savedResultCandidate(execution.id,detail.steps[0].id);
    const delivery = db.prepare("SELECT id,provider_turn_id FROM scheduler_prompt_injections WHERE state='acknowledged' AND kind='turn'").get();
    const receipt = db.prepare("SELECT agent_id,seq,payload_json FROM events WHERE type='provider_final_result'").get();
    if (wrongNativeTurn) {
     assert.equal(delivery.provider_turn_id,'foreign-accepted-turn');
     assert.equal(receipt,undefined,'a different event turn cannot attest the accepted invocation');
     assert.equal(candidate()?.finalResult,false);
    } else {
     assert.ok(receipt);
     assert.equal(JSON.parse(receipt.payload_json).providerTurnId,delivery.provider_turn_id);
     assert.equal(candidate()?.finalResult,true);
     // Mutate the independently committed identity, then the final receipt.
     const rollback=Symbol('native custody test rollback');
     const check=(body,expected)=>assert.throws(()=>db.transaction(()=>{
      body();
      assert.equal(candidate()?.finalResult,expected);
      throw rollback;
     })(),error=>error===rollback);
     for (const identity of [null,'foreign-persisted-turn']) {
      check(()=>db.prepare("UPDATE scheduler_prompt_injections SET provider_turn_id=? WHERE id=?").run(identity,delivery.id),undefined);
     }
     for (const field of ['providerTurnId','workerId']) {
      check(()=>db.prepare("UPDATE events SET payload_json=json_set(payload_json,?,'foreign') WHERE agent_id=? AND seq=?")
       .run('$.'+field,receipt.agent_id,receipt.seq),undefined);
     }
     check(()=>{
      db.prepare("UPDATE scheduler_prompt_injections SET provider_turn_id=NULL WHERE id=?").run(delivery.id);
      db.prepare("UPDATE events SET payload_json=json_remove(payload_json,'$.workerId') WHERE agent_id=? AND seq=?")
       .run(receipt.agent_id,receipt.seq);
      assert.equal(candidate()?.text,temporaryResult,'legacy exact bytes remain reviewable');
     },false);
    }
    allowRecovery=true;
   }
   if (!allowRecovery) {
    await until(() => prior, 'persisted historical report Run');
    assert.equal(turns.length,1);
    await f.reopen();
    if(fault==='after_packet_restart'){
     const {hasExactBranchRecoveryProof}=await import('../../packages/agents/dist/branch-result-recovery-proof.js');
     const db=store.sqlite;
     const check=()=>hasExactBranchRecoveryProof(db,{...prior,conversationId:prior.scopeKey.slice('conversation:'.length)});
     await until(check,'exact durable original and report custody after restart');
     const bad=(sql,...args)=>{
      const rollback=Symbol('rollback evidence mutation');
      assert.throws(()=>db.transaction(()=>{
       if(sql.startsWith('DELETE FROM host_lifecycle_commits'))db.exec('DROP TRIGGER host_lifecycle_commit_immutable_delete');
       assert.ok(db.prepare(sql).run(...args).changes,sql);
       assert.equal(check(),undefined,sql);
       throw rollback;
      })(),error=>error===rollback);
     };
     bad('DELETE FROM scheduler_prompt_injections WHERE id=?',prior.injectionId);
     bad('DELETE FROM prompt_injection_members WHERE injection_id=?',prior.injectionId);
     bad("UPDATE scheduler_prompt_injections SET exact_prompt='wrong bytes' WHERE id=?",prior.injectionId);
     bad("UPDATE provider_inputs SET provider_prompt='wrong bytes' WHERE scheduler_run_id=?",prior.runId);
     bad("UPDATE provider_inputs SET source_manifest_json=json_set(source_manifest_json,'$.activationIds',json_array('wrong')) WHERE scheduler_run_id=?",prior.runId);
     bad("UPDATE agent_activations SET payload_json=json_set(payload_json,'$.resultRepair.sourceRunId','wrong') WHERE id=?",prior.reportId);
     bad("UPDATE provider_inputs SET source_manifest_json=json_set(source_manifest_json,'$.sources[0].ref','wrong') WHERE scheduler_run_id=?",prior.runId);
     bad("DELETE FROM scheduler_run_activations WHERE run_id=?",prior.runId);
     bad("DELETE FROM provider_inputs WHERE scheduler_run_id=?",prior.runId);
     bad("DELETE FROM host_lifecycle_commits WHERE kind='provider-process-registration' AND json_extract(receipt_json,'$.runId')=?",prior.sourceRunId);
     bad("UPDATE scheduler_runs SET fencing_token=fencing_token+1000 WHERE id=?",prior.sourceRunId);
     const wrong = db.prepare("SELECT seq FROM events WHERE type='provider_final_result' AND json_extract(payload_json,'$.executionId')=?").get(prior.sourceRunId);
     const saved = new BranchStore(db,new CoordinationV3Store(db));
     const detail=await read();
     assert.equal(saved.savedResultCandidate(execution.id,detail.steps[0].id)?.text,temporaryResult);
     const rollback = Symbol('rollback wrong output');
     assert.throws(()=>db.transaction(()=>{
      db.prepare("UPDATE events SET payload_json=json_set(payload_json,'$.text',?) WHERE agent_id=? AND seq=?")
       .run('X'.repeat(temporaryResult.length),prior.agentId,wrong.seq);
      assert.equal(saved.savedResultCandidate(execution.id,detail.steps[0].id),undefined);
      throw rollback;
     })(),error=>error===rollback);
     for(const field of ['injectionId','fencingToken']){
      assert.throws(()=>db.transaction(()=>{
       db.prepare("UPDATE events SET payload_json=json_set(payload_json,?,?) WHERE agent_id=? AND seq=?")
        .run('$.'+field,'foreign',prior.agentId,wrong.seq);
       assert.equal(saved.savedResultCandidate(execution.id,detail.steps[0].id),undefined);
       throw rollback;
      })(),error=>error===rollback);
     }

    }
    allowRecovery=true;
   }
   let review;
   if(needsReview){
    const detail = await until(async()=>{const d=await read();return d.execution.effectiveStatus==='needs_attention'&&d;},'uncertain report requires review');
    const savedUrl = `${url}/steps/${detail.steps[0].id}/saved-result`;
    const candidate = f.ok(await f.api('GET',savedUrl));
    const operations=f.ok(await f.api('GET',`${url}/operations`));
    assert.equal(operations.state,'needs_reconciliation');
    assert.equal(operations.agentWaits[0].state,'needs_reconciliation');
    assert.equal(operations.agentWaits[0].nextRetryAt,undefined);
    assert.equal(detail.sealedResults.length,0);
    assert.equal(await providerTurnCount(),1);
    if(fault==='over_inline_limit'){
     assert.deepEqual(candidate,{available:false});
     await post(`${url}/intervene`,{commandKey:randomUUID(),expectedRevision:detail.execution.revision,action:'skip',reason:'Reviewed over-limit result'});
     await until(async()=> (await read()).execution.state==='skipped','oversize saved result may be explicitly skipped');
     assert.equal(turns.length,1);
     return;
    }
    assert.equal(candidate.available,true);
    assert.equal(candidate.text,temporaryResult);
    assert.equal(candidate.outputHash,createHash('sha256').update(temporaryResult).digest('hex'));
    review = {commandKey:randomUUID(),expectedRevision:detail.execution.revision,
     sourceRunId:candidate.sourceRunId,outputHash:candidate.outputHash,disposition:'completed'};
    if(fault==='required_communication'){
     assert.equal(candidate.canComplete,false);
     const refusal=await f.api('POST',savedUrl,review);
     assert.equal(refusal.status,409);
     review={...review,disposition:'blocked'};
    }
    if(invalidState){
     const db=store.sqlite;
     const requestId=db.prepare('SELECT request_id FROM branch_attempts WHERE step_execution_id=?').pluck().get(detail.steps[0].id);
     const request=()=>db.prepare('SELECT state,version FROM coordination_requests WHERE id=?').get(requestId);
     const before=request();
     assert.equal(before.state,'open');
     const refused=await f.api('POST',savedUrl,review);
     assert.equal(refused.status,409);
     assert.match(refused.body.error,/declared state writes/);
     assert.equal(candidate.canComplete,false);
     assert.match(candidate.reason,/declared state writes/);
     assert.deepEqual(request(),before);
     const unchanged=await read();
     assert.equal(unchanged.execution.revision,detail.execution.revision);
     assert.equal(unchanged.sealedResults.length,0);
     assert.deepEqual(f.ok(await f.api('GET',savedUrl)),candidate);
     assert.equal(db.prepare('SELECT 1 FROM branch_commands WHERE execution_id=? AND command_key=?').get(execution.id,review.commandKey),undefined);
     review={...review,disposition:'blocked'};
    }
    if(fault==='state_valid')assert.notEqual(candidate.canComplete,false);
    const recorded=await post(savedUrl,review);
    if(stateReview)await f.reopen();
    assert.deepEqual(await post(savedUrl,review),recorded);
   }
   const done = await until(async () => {
    const detail = await read();
    return detail.execution.state === (review?.disposition==='blocked'?'failed':'completed') && detail;
   }, 'temporary Branch completed');
   const preview=done.steps[0].result.output;
   if(fault.startsWith('long_'))assert.ok(preview.endsWith('…')&&temporaryResult.startsWith(preview.slice(0,-1)));
   else assert.equal(preview,temporaryResult);
   assert.equal(done.sealedResults.length,1);
   if(stateReview)assert.deepEqual(done.sealedResults[0].result.stateUpdate?.updates,invalidState?undefined:{board:['reviewed']});
   const retired = await until(() => {
    const resource = store.sqlite.prepare('SELECT * FROM branch_resources WHERE execution_id=?').get(execution.id);
    return resource?.state === 'retired' && resource;
   }, 'temporary resource retired');
   assert.equal(await providerTurnCount(),1,
    'no replay, reporting provider, or extra tool effects');
   await f.reopen();
   assert.deepEqual((await read()).sealedResults,done.sealedResults);
   const stepEvidence = f.ok(await f.api('GET',`${url}/steps/${done.steps[0].id}/evidence`));
   assert.equal(stepEvidence.retiredResource.agentIds.length,1);
   assert.equal(stepEvidence.sealedResult.result.output,temporaryResult);
   assert.equal(store.getAgent(retired.root_agent_id),undefined);
   const receipts=store.sqlite.prepare('SELECT kind,evidence_json FROM branch_checkpoints WHERE execution_id=?').all(execution.id);
   assert.equal(receipts.filter(row => row.kind === 'resource_retired').length,1);
   if(fault==='healthy'){
    assert.equal(stepEvidence.resultRecovery,undefined);
    return;
   }
   const hash=createHash('sha256').update(temporaryResult).digest('hex');
   assert.equal(stepEvidence.resultRecovery.kind,review?'reviewed_saved_result':'exact_saved_result');
   assert.equal(stepEvidence.resultRecovery.outputHash,hash);
   const recovered=receipts.filter(row=>row.kind===(review?'saved_agent_result_recovered':'exact_agent_result_recovered'));
   assert.equal(recovered.length,1);
   const evidence=JSON.parse(recovered[0].evidence_json);
   assert.equal(evidence.outputHash,hash);
   const updates=store.sqlite.prepare("SELECT id,actor_kind,payload_json FROM coordination_request_updates WHERE request_id=? AND resulting_state=?").all(evidence.requestId,review?.disposition??'completed');
   assert.equal(updates.length,1);
   const terminal=JSON.parse(updates[0].payload_json);
   assert.equal(updates[0].actor_kind,'system');
   assert.equal(terminal.text,temporaryResult);
   if(review){
    assert.equal(terminal.recovery.reviewedBy,'local-operator');
    assert.equal(terminal.communicationEventId,undefined);
   }
   else{
    assert.equal(updates[0].id,evidence.updateId);
    assert.equal(terminal.executionId,evidence.sourceRunId);
    assert.equal(terminal.recovery.sourceFence,evidence.sourceFence);
    assert.equal(terminal.recovery.outputHash,hash);
    assert.equal(terminal.recovery.mode,'exact_saved_output');
    assert.equal(terminal.recovery.reviewedBy,undefined);
   }
  }, {storeFactory:root => (store = new AgentStore(root)),
   ...(nativeCodex?{nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true,mismatchedTurnAcceptance:wrongNativeTurn})).adapter}:{}),
   providerRunPlan:({input}) => {
   turns.push(input.prompt);
   assert.equal(turns.length,1,'an unscoped provider turn must never be used as repair');
   return {output:false,...(stateReview||['healthy','progress_only','unwitnessed_final'].includes(fault)?{}:{nativeFinalResult:temporaryResult}),run:async (s,_input,turn) => {
    if(fault==='healthy'){
     assert.equal((await s.tool('ponderosa_update_request',{text:temporaryResult})).success,true);
     return;
    }
    s.events.push({type:'text',delta:fault==='progress_only'?temporaryResult+'\n\n':temporaryResult,
     ...(fault==='progress_only'?{presentation:'progress'}:{})});
    s.events.push({type:'response_text',kind:'complete',phase:'final_answer',text:temporaryResult,
     providerTurnId:turn.turnId,itemId:'answer',...(fault==='progress_only'?{}:{finalSnapshot:true})});
   }};
  }});
 });
}

test('persistent Branch native final settles five residents twice across startup', {timeout:90000}, async t=>{
 let store,native,held,hold=true;
 const recover=BranchStore.prototype.recoverExactResult;
 t.mock.method(BranchStore.prototype,'recoverExactResult',function(...args){
  if(hold){held={branchStore:this,args};return;}
  return recover.apply(this,args);
 });
 const {requireExactRunStartsDrained}=await import('../../packages/agents/dist/provider-start-journal.js');
 await withFixture(t,async f=>{
  const post=async(url,body)=>f.ok(await f.api('POST',url,body));
  const branchOwner=await branch(f,'Resident board');
  const conversation=await chat(f,branchOwner);
  const residents=[];
  for(let i=0;i<5;i++){
   const agent=await post(`/api/branches/engine/projects/${conversation.projectId}/agents`,{
    conversationId:conversation.id,title:`Resident ${i}`,engine:'codex',idempotencyKey:randomUUID(),
   });
   residents.push(agent);
  }
  const steps=residents.map((_,i)=>({id:`r${i}`,kind:'agent',target:{kind:'persistent_agent',ref:`r${i}`},
   instructions:`Update board slot ${i} using only native final text.`,stateWrites:['board']}));
  await post('/api/branches/deploy',{branchId:branchOwner.id,chatId:'',expectedVersionId:'',idempotencyKey:randomUUID(),
   definition:{schema:'ponderosa.branch.v1',name:branchOwner.name,trigger:{kind:'manual'},entry:steps[0].id,controls:[],steps,
    edges:steps.slice(1).map((step,i)=>({id:`next${i}`,from:steps[i].id,to:step.id,on:'success'})),
    state:{board:{initial:[],reducer:'append'}},policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}},
   bindings:{agents:Object.fromEntries(residents.map((agent,i)=>[steps[i].id,agent.id])),directories:{}}});
  const turns=async()=>(await native.requests()).filter(row=>row.method==='turn/start');
  const threads=[];
  for(let repeat=0;repeat<2;repeat++){
   const execution=await post(`/api/branches/${branchOwner.id}/executions`,{input:'Update board',occurrenceKey:randomUUID()});
   const read=async()=>f.ok(await f.api('GET',`/api/branch-executions/${execution.id}`));
   const board=[];
   for(let i=0;i<residents.length;i++){
    const index=repeat*residents.length+i;
    const turn=await until(async()=>(await turns())[index],`resident turn ${index+1}`,4000);
    const thread=turn.params.threadId;
    if(repeat===0)threads.push(thread);
    else assert.equal(thread,threads[i],'resident resumes its own native session on repeat');
    for(const prior of board)assert.ok(JSON.stringify(turn).includes(prior),'later resident sees the sealed board');
    const marker=`board-marker-${repeat}-${i}`;
    board.push(marker);
    const output=JSON.stringify({board:[marker]});
    await native.sendAnswer(output,thread);
    if(index===0){
     const detail=await until(async()=>{const value=await read();return value.execution.effectiveStatus==='needs_attention'&&value;},'held exact resident output');
     const db=store.sqlite;
     const candidate=()=>new BranchStore(db,new CoordinationV3Store(db)).savedResultCandidate(execution.id,detail.steps[0].id);
     const saved=candidate();
     assert.equal(saved?.finalResult,true);
     assert.equal(saved.text,output);
     const run=db.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(saved.sourceRunId);
     assert.equal(run.status,'completed');
     const claim=db.prepare("SELECT json_extract(receipt_json,'$.generation') generation FROM host_lifecycle_commits WHERE kind='provider-start-admission' AND json_extract(receipt_json,'$.runId')=?").get(run.id);
     assert.deepEqual(claim,{generation:null});
     assert.equal(db.prepare('SELECT count(*) n FROM branch_resources WHERE execution_id=?').get(execution.id).n,0);
     const scope={runId:run.id,runFence:run.fencing_token,workerId:run.lease_owner,agentId:residents[0].id,
      projectId:conversation.projectId,conversationId:conversation.id};
     assert.throws(()=>requireExactRunStartsDrained(db,scope,true),/Provider start generation differs/);
     let startError;
     try{requireExactRunStartsDrained(db,{...scope,persistentRequestId:saved.requestId},true);}catch(error){startError=error.message;}
     t.diagnostic(`Resident has native result and null start generation; scoped start proof: ${startError??'accepted'}`);
     assert.ok(held);
     if(!startError){
      const {holdProviderStart}=await import('../../packages/agents/dist/provider-start-journal.js');
      const {payloadHash,stableJson}=await import('../../packages/agents/dist/coordination-v3-canonical-json.js');
      const state=()=>db.prepare('SELECT state FROM coordination_requests WHERE id=?').get(saved.requestId).state;
      const updateEvent=(field,value)=>db.prepare("UPDATE events SET payload_json=json_set(payload_json,?,?) WHERE agent_id=? AND seq=?")
       .run('$.'+field,value,scope.agentId,saved.outputSeq);
      const mutatePin=(table,column,id,edit)=>{
       const pin=JSON.parse(db.prepare(`SELECT ${column} bytes FROM ${table} WHERE id=?`).get(id).bytes);
       edit(pin);
       db.prepare(`UPDATE ${table} SET ${column}=?,content_hash=? WHERE id=?`).run(stableJson(pin),payloadHash(pin),id);
      };
      const attempt=detail.attempts[0],rollback=Symbol('restore exact fixture');
      const check=(label,mutation,expected)=>assert.throws(()=>db.transaction(()=>{
       mutation();
       recover.apply(held.branchStore,held.args);
       assert.equal(state(),expected,label);
       throw rollback;
      })(),error=>error===rollback,label);
      const receipt=db.prepare(`SELECT identity FROM host_lifecycle_commits
       WHERE kind='provider-start-admission' AND json_extract(receipt_json,'$.runId')=?`).get(run.id);
      check('valid evidence reaches the canonical Request update',()=>{},'completed');
      const refusals=[
       ['different pinned Agent',()=>mutatePin('branch_bindings','bindings_json',execution.bindingRevisionId,pin=>{pin.agents.r0=residents[1].id;})],
       ['moved resident',()=>db.prepare('UPDATE agents SET conversation_id=NULL WHERE id=?').run(scope.agentId)],
       ['archived Chat',()=>db.prepare('INSERT INTO chat_archives VALUES(?,?)').run(scope.conversationId,run.terminal_at)],
       ['cancelled execution',()=>db.prepare('UPDATE branch_executions SET cancel_requested=1 WHERE id=?').run(execution.id)],
       ['cancelling path',()=>db.prepare("UPDATE branch_paths SET state='canceling' WHERE step_execution_id=?").run(attempt.stepExecutionId)],
       ['newer attempt',()=>db.prepare(`INSERT INTO branch_attempts(id,step_execution_id,number,state,input_hash,created_at,updated_at)
        SELECT ?,step_execution_id,number+1,'prepared',input_hash,created_at,updated_at FROM branch_attempts WHERE id=?`).run(randomUUID(),attempt.id)],
       ['required user Communication',()=>mutatePin('branch_versions','definition_json',execution.versionId,pin=>{pin.steps[0].requireUserCommunication=true;})],
       ['lost native receipt',()=>db.prepare("DELETE FROM events WHERE agent_id=? AND seq=?").run(scope.agentId,saved.outputSeq)],
       ['wrong native output hash',()=>updateEvent('outputHash','foreign')],
       ['wrong native turn',()=>updateEvent('providerTurnId','foreign')],
       ['wrong native fence',()=>updateEvent('fencingToken',scope.runFence+1)],
       ['invalid board update',()=>{
        const invalid=JSON.stringify({board:100});
        updateEvent('text',invalid);
        updateEvent('outputHash',createHash('sha256').update(invalid).digest('hex'));
       }],
       ['unsettled provider start',()=>{
        // Inject missing custody evidence in this rolled-back local fixture only.
        db.exec('DROP TRIGGER host_lifecycle_commit_immutable_delete');
        db.prepare("DELETE FROM host_lifecycle_commits WHERE kind='provider-start-settlement' AND identity=?").run(receipt.identity);
       }],
       ['unknown provider start',()=>holdProviderStart(db,receipt.identity)],
      ];
      for(const [label,mutation] of refusals)check(label,mutation,'open');
      t.diagnostic(`Refused ${refusals.length} conflicting saved-result cases; restored the original open Request`);
      assert.equal(state(),'open');
     }
     // Restart with the original exact result and no synthetic success writes.
     hold=false;
     await f.reopen();
     const original=await until(()=>store.sqlite.prepare("SELECT state FROM coordination_requests WHERE id=? AND state='completed'").get(saved.requestId),'resident Request settles on startup',4000);
     assert.equal(original.state,'completed');
     assert.equal(startError,undefined);
    }
   }
   const detail=await until(async()=>{const value=await read();return value.execution.state==='completed'&&value;},'five sealed results',5000);
   assert.equal(detail.sealedResults.length,5);
   assert.deepEqual(detail.sealedResults.map(seal=>seal.result.stateUpdate.revision),[1,2,3,4,5]);
   assert.deepEqual(detail.sealedResults.flatMap(seal=>seal.result.stateUpdate.updates.board),board);
   const db=store.sqlite;
   const requests=db.prepare(`SELECT r.id,r.recipient_agent_id,r.state,(SELECT count(*) FROM coordination_request_updates u
    WHERE u.request_id=r.id AND u.actor_id='branch-result-recovery' AND u.resulting_state='completed') AS recovered
    FROM branch_attempts a JOIN branch_step_executions s ON s.id=a.step_execution_id
    JOIN coordination_requests r ON r.id=a.request_id WHERE s.execution_id=? ORDER BY s.rowid`).all(execution.id);
   assert.deepEqual(requests.map(x=>x.recipient_agent_id),residents.map(x=>x.id));
   assert.equal(requests.every(x=>x.state==='completed'&&x.recovered===1),true);
   assert.equal(db.prepare("SELECT count(*) n FROM branch_checkpoints WHERE execution_id=? AND kind='exact_agent_result_recovered'").get(execution.id).n,5);
   assert.equal((await turns()).length,(repeat+1)*5,'only the original provider work ran');
  }
  await f.reopen();
  assert.equal((await turns()).length,10,'repeated startup never leases repair work');
  for(const agent of residents)assert.equal(store.getAgent(agent.id).conversationId,conversation.id);
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir)),nativeAdapterForEngine:async root=>{
  native??=await inertCodex(root,{advertiseModels:true,uniqueThreads:true});
  return native.adapter;
 }});
});
