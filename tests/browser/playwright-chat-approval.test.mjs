import test from 'node:test';
import assert from 'node:assert/strict';
import {withFixture, until} from '../shared/fixture.mjs';

import {normalizeElicitationRequest} from '../../packages/engines/dist/codex-app-server.js';
import {RuntimeElicitationBroker} from '../../apps/server/dist/runtime-elicitation-broker.js';

const confirm=(tool,params={},overrides={})=>normalizeElicitationRequest({
  mode:'form',serverName:'playwright',message:'Allow tool "browser_navigate"?',
  requestedSchema:{type:'object',properties:{}},
  _meta:{codex_approval_kind:'mcp_tool_call',tool_name:tool,tool_params:params},...overrides,
});
const navigation=confirm('browser_navigate');

test('only named Codex browsing confirmations qualify, even with identical prompt text',()=>{
  const broker=new RuntimeElicitationBroker();
  for(const tool of ['browser_navigate','browser_snapshot','browser_type','browser_close','browser_navigate_back'])
    assert.equal(broker.canApproveBrowsing(confirm(tool,{submit:false})),true,tool);
  for(const tool of ['browser_file_upload','browser_click','browser_evaluate','browser_run_code','browser_press_key','browser_install','browser_tabs'])
    assert.equal(broker.canApproveBrowsing(confirm(tool)),false,tool);
  for(const request of [
    confirm('browser_type',{submit:true}),confirm('browser_type',null),confirm('browser_navigate',{}, {_meta:null}),
    confirm('browser_navigate',{}, {serverName:'other'}),confirm('browser_navigate',{}, {serverName:' playwright '}),
    confirm('browser_navigate',{}, {requestedSchema:{type:'object',properties:{email:{type:'string'}}}}),
    confirm('browser_navigate',{}, {_meta:{tool_name:'browser_navigate'}}),
    confirm('browser_navigate',{}, {_meta:{codex_approval_kind:'mcp_tool_call',tool_name:'browser_navigate',codex_sensitive_action:true}}),
    confirm('browser_navigate',{}, {_meta:{codex_approval_kind:'mcp_tool_call',tool_name:'browser_navigate',codex_requires_user_input:true}}),
    {...navigation,blocking:false}, {...navigation,nativeApproval:{kind:'tool'}},
  ])assert.equal(broker.canApproveBrowsing(request),false,JSON.stringify(request));
});

test('Playwright browsing stays in the chosen Chat, survives restart, and can be revoked', async t=>{
  await withFixture(t,async f=>{
    const chat=await f.createChat('Browser test'), other=await f.createChat('Separate Chat');
    const path=id=>'/api/conversations/'+id+'/capabilities';
    const read=async id=>f.ok(await f.api('GET',path(id))).playwrightBrowsing;
    const set=(id,allow)=>f.api('PUT',path(id)+'/playwright-browsing',{allow});
    assert.equal(await read(chat.id),false);
    assert.equal((await set(chat.id,'true')).status,400);
    assert.equal((await set('missing',true)).status,404);
    assert.equal((await f.api('PATCH','/api/workspace/preferences',{playwrightBrowsingChats:[chat.id]})).status,400);

    const agent=await f.createIdleAgent(chat,'Browser tester');
    const ask=async (request,remember=false)=>{
      let result;
      const previous=(await f.detail(agent.id)).runs.map(r=>r.id);
      f.plans.set(agent.id,[{onStart:async s=>{result=await s.elicit(request)}}]);
      await f.send(agent.id,'Controlled page check');
      const decision=await until(async()=>f.ok(await f.api('GET','/api/decisions?status=pending&agentId='+agent.id))
        .find(d=>d.agentId===agent.id&&d.runtimeAction),'Playwright confirmation');
      const answer=optionId=>f.api('POST','/api/decisions/'+decision.id+'/respond',{optionId});
      assert.equal(decision.options.some(o=>o.id==='allow_chat_browsing'),remember);
      if(!remember)assert.equal((await answer('allow_chat_browsing')).status,400);
      f.ok(await answer(remember?'allow_chat_browsing':'decline'));
      await f.settled(agent.id,previous);
      assert.equal(result.action,remember?'accept':'decline');
    };
    await ask(navigation,true);
    assert.equal(await read(chat.id),true);
    assert.equal(await read(other.id),false);
    assert.equal((await set(other.id,true)).status,200);
    assert.equal((await set(other.id,false)).status,200);
    assert.equal(await read(chat.id),true);
    await f.reopen();
    assert.equal(await read(chat.id),true);
    let result;
    const previous=(await f.detail(agent.id)).runs.map(r=>r.id);
    f.plans.set(agent.id,[{onStart:async s=>{result=await s.elicit({...navigation,message:'Close this page?'})}}]);
    await f.send(agent.id,'Next run in the same Chat');
    await f.settled(agent.id,previous);
    assert.equal(result.action,'accept');
    await ask(confirm('browser_click'));
    await ask(confirm('browser_file_upload'));
    await ask(confirm('browser_type',{submit:true}));
    await ask({...navigation,serverName:'different'});
    f.ok(await set(chat.id,false));
    assert.equal(await read(chat.id),false);
    await f.reopen();
    assert.equal(await read(chat.id),false);
    assert.deepEqual(f.ok(await f.api('GET','/api/workspace/capabilities/tool-approvals')).rules,[]);
  });
});
