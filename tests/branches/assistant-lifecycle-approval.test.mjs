import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {AgentStore, BranchStore, CapabilityPolicyStore, CoordinationV3Store} from '@ponderosa/agents';
import {CAPABILITY_IDS} from '@ponderosa/core';
import {until, withFixture} from '../shared/fixture.mjs';

async function withAssistant(t, exercise) {
  let store, branches, runError;
  await withFixture(t, async f => {
    const {app:assistant} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
    const send = () => f.api('POST',`/api/branches/engine/agents/${assistant.agentId}/messages`,
      {text:'Exercise the disposable workflow approval.',idempotencyKey:randomUUID()}).then(f.ok);
    const approve = id => f.api('POST',`/api/branches/engine/decisions/${id}/respond`,{optionId:'approve'}).then(f.ok);
    const plan = run => f.plans.set(assistant.agentId,[{output:false,run:async session => {
      try { await run(session); }
      catch (error) { runError = error; throw error; }
    }}]);
    const wait = (read, label) => until(() => {
      if (runError) throw runError;
      return read();
    }, label);
    const currentRun = () => store.sqlite.prepare(
      "SELECT id FROM scheduler_runs WHERE agent_id=? AND status='running'").pluck().get(assistant.agentId);
    await exercise({f, send, approve, plan, wait, currentRun, store:()=>store, branches:()=>branches, assistant});
  }, {storeFactory:directory => {
    store = new AgentStore(directory);
    branches = new BranchStore(store.sqlite,new CoordinationV3Store(store.sqlite));
    return store;
  }});
}

async function branchTool(f, session, args, status=200) {
  const result = await f.tool(session,'ponderosa_branches',args);
  assert.equal(result.status,status,JSON.stringify(result.body));
  return result.body;
}

function definition(name, steps, edges=[], trigger={kind:'manual'}) {
  return {schema:'ponderosa.branch.v1',name,entry:steps[0].id,trigger,steps,edges,controls:[],
    policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}};
}

const pinsOf = branch => ({branchId:branch.branchId ?? branch.id,versionId:branch.versionId,bindingRevisionId:branch.bindingRevisionId});
const script = (id, source) => ({id,kind:'script',runtime:'node',cwdRef:'root',timeoutMs:30_000,source});

for (const scenario of ['unchanged', 'changed policy', 'revoked action', 'restricted applying Run']) {
  test(`Enable approval across Assistant Runs and Engine restart (${scenario})`, async t => {
    await withAssistant(t, async ({f, send, approve, plan, wait, currentRun, store, branches, assistant}) => {
      let requested, outcome;
      const name = 'Durable approval schedule';
      const schedule = {scheduleKind:'interval',everyMs:600_000,startsAt:'2035-01-01T00:00:00.000Z'};
      plan(async session => {
        const branch = args => branchTool(f,session,args);
        const draft = await branch({operation:'create',name,idempotencyKey:'create'});
        const original = {...pinsOf(draft),draftRevision:draft.draftRevision};
        const saved = await branch({operation:'save',...original,idempotencyKey:'save',
          definition:definition(name,[script('run','console.log("fixture");')],[],{kind:'schedule',configRef:'cadence'}),
          bindings:{agents:{},directories:{root:f.root},triggers:{cadence:{enabled:true,sourceConfig:schedule}}}});
        const published = await branch({operation:'publish',...original,draftRevision:saved.draftRevision,idempotencyKey:'publish'});
        const pins = pinsOf(published);
        const approval = await branch({operation:'request_enable',...pins,idempotencyKey:'review'});
        assert.equal(approval.state,'awaiting_approval');
        requested = {pins,decisionId:approval.decisionId,run:currentRun()};
      });
      await send();
      await wait(()=>requested,'requested Enable review');
      await f.settled(assistant.agentId,[],'/api/branches/engine');
      assert.equal(branches().trigger(requested.pins.branchId).enabled,false);
      await f.reopen();
      if (scenario === 'changed policy' || scenario === 'revoked action') {
        new CapabilityPolicyStore(store().sqlite).put({scopeKind:'branch',scopeId:requested.pins.branchId,expectedRevision:0,
          restrictedCapabilityIds:[scenario === 'changed policy' ? CAPABILITY_IDS.browserRead : CAPABILITY_IDS.scripts]});
      }
      plan(async session => {
        const args = {operation:'enable',...requested.pins,decisionId:requested.decisionId};
        const applyingRun = currentRun();
        assert.ok(requested.run && applyingRun);
        assert.notEqual(requested.run,applyingRun);
        if (scenario === 'restricted applying Run') {
          new CapabilityPolicyStore(store().sqlite).put({scopeKind:'run',scopeId:applyingRun,expectedRevision:0,
            restrictedCapabilityIds:[CAPABILITY_IDS.scripts]});
        }
        const result = await f.tool(session,'ponderosa_branches',args);
        t.diagnostic(JSON.stringify({requestingRun:requested.run,applyingRun,status:result.status,error:result.body.error}));
        if (scenario === 'unchanged') {
          assert.equal(result.status,200,JSON.stringify(result.body));
          assert.equal(result.body.enabled,true);
          const replay = await branchTool(f,session,args);
          assert.equal(replay.actionId,result.body.actionId);
          assert.equal(replay.replayed,true);
        } else {
          assert.equal(result.status,400,JSON.stringify(result.body));
          assert.match(result.body.error,scenario === 'changed policy' ? /access changed/ : /restrictions prevent/);
        }
        outcome = true;
      });
      await approve(requested.decisionId);
      await wait(()=>outcome,'new Run applied the exact Decision');
      assert.equal(branches().getBranch(requested.pins.branchId).enabled,scenario==='unchanged');
      assert.equal(branches().trigger(requested.pins.branchId).enabled,scenario==='unchanged');
    });
  });
}

test('Delete review and admission refuse an active execution in a called workflow', async t => {
  await withAssistant(t, async ({f, send, approve, plan, wait, store, branches}) => {
    const parentMarker = join(f.root,'parent');
    const childMarker = join(f.root,'child');
    const hold = (id, path) => script(id,`import {existsSync,writeFileSync} from 'node:fs';
      const path=${JSON.stringify(path)};
      writeFileSync(path,'started');
      while (!existsSync(path+'.go')) await new Promise(resolve=>setTimeout(resolve,25));`);
    const deploy = (name, workflow, bindings) => {
      const branch = branches().create(name,randomUUID());
      return branches().deploy({chatId:'',branchId:branch.id,expectedVersionId:'',idempotencyKey:randomUUID(),
        definition:workflow,bindings:{agents:{},directories:{root:f.root},...bindings}});
    };
    const child = deploy('Called workflow',definition('Called workflow',[hold('hold',childMarker)]));
    const parent = deploy('Parent workflow',definition('Parent workflow',[hold('hold',parentMarker),
      {id:'call',kind:'branch_call',branchRef:'child'}],[{id:'next',from:'hold',to:'call',on:'success'}]),
      {branches:{child:child.id}});
    branches().setEnabled(child.id,true);
    branches().setEnabled(parent.id,true);
    const execution = branches().accept(parent.id,'parent-run','');
    await wait(()=>existsSync(parentMarker),'parent Script started');
    const pins = pinsOf(parent);
    let request, injection, completed;
    plan(async session => {
      request = await branchTool(f,session,{operation:'request_delete',...pins,idempotencyKey:'before-call'});
      assert.equal(request.state,'awaiting_approval');
      const steeringInjectionId = await wait(()=>injection,'operator approval delivered');
      const args = {...pins,steeringInjectionId};
      const refusal = /called execution in another workflow is still active/;
      const apply = await branchTool(f,session,{operation:'delete',...args,decisionId:request.decisionId},409);
      assert.match(apply.error,refusal);
      const review = await branchTool(f,session,{operation:'request_delete',...args,idempotencyKey:'during-call'},409);
      assert.match(review.error,refusal);
      completed = true;
    });
    await send();
    await wait(()=>request,'approval before child admission');
    writeFileSync(parentMarker+'.go','continue');
    await wait(()=>existsSync(childMarker),'called workflow started its own Script');
    const [called] = branches().listExecutions(child.id);
    assert.equal(called.parentExecutionId,execution.id);
    assert.equal(called.state,'running');
    await approve(request.decisionId);
    injection = (await wait(()=>f.steers.at(-1),'approval steered to requesting Run')).input.clientMessageId;
    await wait(()=>completed,'both native deletion requests refused');
    assert.equal(branches().getBranch(parent.id).enabled,true);
    assert.equal(branches().getBranch(child.id).enabled,true);
    assert.equal(branches().execution(called.id).state,'running');
    assert.equal(store().sqlite.prepare('SELECT cancel_requested FROM branch_executions WHERE id=?').pluck().get(called.id),0);
    assert.equal(store().sqlite.prepare("SELECT count(*) FROM workspace_agent_actions WHERE operation='branches.delete'").pluck().get(),0);
    writeFileSync(childMarker+'.go','finish normally');
    await wait(()=>branches().execution(execution.id)?.state==='completed','parent completes after the child settles');
    assert.equal(branches().execution(called.id).state,'completed');
  });
});

test('A later Assistant Run refuses Delete when the operator removed the reviewed workflow', async t => {
  await withAssistant(t, async ({f, send, approve, plan, wait, currentRun, store, branches, assistant}) => {
    const target = branches().create('Operator deletion race',randomUUID());
    const pins = pinsOf(target);
    let review, reviewRun, applyRun, operatorDeleted, checked;
    plan(async session => {
      review = await branchTool(f,session,{operation:'request_delete',...pins,idempotencyKey:'review'});
      reviewRun = currentRun();
    });
    await send();
    await wait(()=>reviewRun,'requesting Run saved its Delete review');
    await f.settled(assistant.agentId,[],'/api/branches/engine');

    plan(async session => {
      applyRun = currentRun();
      assert.notEqual(applyRun,reviewRun);
      await wait(()=>operatorDeleted,'operator removed workflow before Assistant admission');
      const args = {operation:'delete',...pins,decisionId:review.decisionId};
      for (let retry=0;retry<2;retry++) {
        const refusal = await branchTool(f,session,args,404);
        assert.match(refusal.error,/already absent and has no matching deletion receipt/);
      }
      checked = true;
    });
    await approve(review.decisionId);
    await wait(()=>applyRun,'approved Delete reached a later Run');
    const decisionPath = '/api/branches/engine/decisions?id='+review.decisionId;
    const approved = f.ok(await f.api('GET',decisionPath));
    assert.equal(approved[0].response.optionId,'approve');
    const operatorPath = '/api/branches/'+target.id;
    f.ok(await f.api('DELETE',operatorPath));
    await wait(()=>!branches().getBranch(target.id),'operator deletion complete');
    assert.deepEqual(f.ok(await f.api('DELETE',operatorPath)),{deleted:true,pending:false});
    operatorDeleted = true;
    await wait(()=>checked,'later Run refused both exact attempts');
    assert.deepEqual(f.ok(await f.api('GET',decisionPath)),approved);
    assert.equal(store().sqlite.prepare("SELECT count(*) FROM workspace_agent_actions WHERE operation='branches.delete'").pluck().get(),0);
    t.diagnostic('Both exact Assistant calls returned 404 after the operator removed the reviewed target. The operator retry succeeded.');
  });
});

test('Assistant Delete rechecks native admission after review and rolls back its receipt on admission failure', async t => {
  await withAssistant(t, async ({f, send, approve, plan, wait, store, branches}) => {
    const marker = join(f.root,'local-deletion-race');
    const target = branches().create('Native deletion race',randomUUID());
    const deployed = branches().deploy({chatId:'',branchId:target.id,expectedVersionId:'',idempotencyKey:'publish',
      definition:definition(target.name,[script('hold',`import {writeFileSync} from 'node:fs';
        writeFileSync(${JSON.stringify(marker)},'started');
        await new Promise(resolve=>setTimeout(resolve,25_000));`)]),
      bindings:{agents:{},directories:{root:f.root}}});
    branches().setEnabled(target.id,true);
    const pins = pinsOf(deployed);
    const reviews = new Map(), injections = new Map();
    let execution, completed;
    const noAdmission = () => {
      assert.equal(store().sqlite.prepare("SELECT count(*) FROM workspace_agent_actions WHERE operation='branches.delete'").pluck().get(),0);
      assert.equal(store().sqlite.prepare('SELECT deleting FROM branches WHERE id=?').pluck().get(target.id),0);
      assert.equal(store().sqlite.prepare('SELECT cancel_requested FROM branch_executions WHERE id=?').pluck().get(execution.id),0);
      assert.equal(branches().execution(execution.id).state,'running');
    };
    plan(async session => {
      const reviewedCommand = async (key, steeringInjectionId) => {
        const decision = await branchTool(f,session,{operation:'request_delete',...pins,idempotencyKey:key,
          ...(steeringInjectionId?{steeringInjectionId}:{})});
        reviews.set(key,decision.decisionId);
        return {operation:'delete',...pins,decisionId:decision.decisionId,
          steeringInjectionId:await wait(()=>injections.get(key),'operator approved '+key)};
      };

      const stale = await reviewedCommand('before-execution');
      assert.match((await branchTool(f,session,stale,409)).error,/affected resources changed/);
      noAdmission();

      const fresh = await reviewedCommand('after-execution',stale.steeringInjectionId);
      store().sqlite.exec(`CREATE TEMP TRIGGER reject_review_delete BEFORE UPDATE OF deleting ON branches
        WHEN NEW.id='${target.id}' AND NEW.deleting=1 AND EXISTS (
          SELECT 1 FROM workspace_agent_actions WHERE operation='branches.delete'
        ) BEGIN SELECT RAISE(ABORT,'fixture interrupted after receipt insertion'); END`);
      try {
        assert.match((await branchTool(f,session,fresh,400)).error,/fixture interrupted after receipt insertion/);
        noAdmission();
      } finally { store().sqlite.exec('DROP TRIGGER reject_review_delete'); }

      const admitted = await branchTool(f,session,fresh);
      assert.equal(admitted.replayed,false);
      assert.ok(admitted.deleted || admitted.pending);
      await wait(()=>!branches().getBranch(target.id),'reviewed active workflow drained');
      const replay = await branchTool(f,session,fresh);
      assert.deepEqual(replay,{branchId:target.id,deleted:true,pending:false,replayed:true});
      assert.equal(store().sqlite.prepare("SELECT count(*) FROM workspace_agent_actions WHERE operation='branches.delete'").pluck().get(),1);
      completed = true;
    });
    await send();
    const respond = async key => {
      const id = await wait(()=>reviews.get(key),'review '+key);
      const before = f.steers.length;
      await approve(id);
      injections.set(key,(await wait(()=>f.steers[before],'operator answer '+key)).input.clientMessageId);
    };
    await wait(()=>reviews.get('before-execution'),'review before execution admission');
    execution = branches().accept(target.id,'race-execution','');
    await wait(()=>existsSync(marker),'new execution reached Script after review');
    await respond('before-execution');
    await respond('after-execution');
    await wait(()=>completed,'native Delete passed fresh review, rollback and exact replay');
    t.diagnostic('A new execution invalidated the first review. A native failure rolled back the second receipt, and the same Decision then safely admitted one deletion.');
  });
});
