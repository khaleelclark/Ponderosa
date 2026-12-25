import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AgentStore, CoordinationV3Store } from '../../packages/agents/dist/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
function replyLineageFixture(t) {
 const dir=mkdtempSync(path.join(tmpdir(),'exact-reply-lineage-'));
 const store=new AgentStore(dir), v3=new CoordinationV3Store(store.sqlite,{canonicalTaskDecisions:()=>[]});
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const projectId=store.createProject({label:'Reply lineage',hostPath:dir,defaultEngine:'codex'}).id;
 const conversationId=store.createConversation(projectId,{title:'Exact sources'}).id;
 const agentId=store.createAgent(projectId,{title:'Assistant',engine:'codex',conversationId}).id;
 const worker=store.createAgent(projectId,{title:'Worker',engine:'codex',conversationId}).id;
 const scopeKey='conversation:'+conversationId;
 const audience={kind:'user_agent',agentId,userId:'local-operator'};
 const event=(sender,text)=>({schemaVersion:2,eventId:randomUUID(),projectId,conversationId,sender,intent:'user_dm',audience,text,createdAt:new Date().toISOString()});
 const send=text=>{
  const communication=event({kind:'user',userId:'local-operator'},text);
  const result=v3.recordRuntimeCommunication({id:communication.eventId,projectId,scopeKey,sender:communication.sender,intent:'user_dm',
   audience,payload:{communication},activation:{agentId,kind:'human_message',priority:100,dispatchPolicy:'next_run',promptClass:'human'}});
  return {...communication,activationId:result.activationId};
 };
 const report=send('Prepare the report.'),review=send('Review the design.');
 const lease=v3.leaseNextRun({workerId:'reply-lineage',coalesceLimit:2});
 const confirm=run=>{
  v3.markRunStarted(run.runId,run.fencingToken);
  v3.preparePromptInjection({...run,prompt:'Inert reply custody'});
  v3.markPromptSubmitted(run);
  v3.acknowledgePromptInjection(run);
 };
 confirm(lease);
 return {store,v3,report,review,lease,worker,
  read:(root,run=lease)=>v3.requiredReplyObligationsForRun(run.runId).find(o=>o.sourceActivationId===root.activationId),
 };
}

for (const phase of ['initial','final']) test(`an exact ${phase} reply recovery leaves the sibling’s final on its origin Run`, t => {
 const f = replyLineageFixture(t);
 f.v3.completeRun(f.lease.runId, f.lease.fencingToken);
 const recovery = f.read(f.review).recoveryActivationId;
 const otherRecovery = f.read(f.report).recoveryActivationId;
 assert.ok(recovery && otherRecovery && recovery !== otherRecovery);
 // Represent an already delegated sibling final in the retained origin Run.
 const sqlite = f.store.sqlite;
 sqlite.prepare("UPDATE required_reply_obligations SET delivery_phase='final',state='pending',recovery_activation_id=NULL WHERE run_id=? AND source_activation_id=?")
    .run(f.lease.runId, f.report.activationId);
 sqlite.prepare("UPDATE agent_activations SET state='cancelled' WHERE id=?").run(otherRecovery);
 sqlite.prepare('UPDATE required_reply_obligations SET delivery_phase=? WHERE run_id=? AND source_activation_id=?')
  .run(phase, f.lease.runId, f.review.activationId);
 const expected = f.read(f.report);
 const {available_at:now} = sqlite.prepare('SELECT available_at FROM agent_activations WHERE id=?').get(recovery);
 const next = f.v3.leaseNextRun({workerId:'exact-recovery',coalesceLimit:1,now,excludedAgentIds:[f.worker]});
 assert.deepEqual(next.activationIds,[recovery]);
 assert.deepEqual(f.read(f.report), expected);
 assert.equal(f.read(f.report,next), undefined);
 const [owned] = f.v3.requiredReplyObligationsForRun(next.runId);
 assert.equal(f.v3.requiredReplyObligationsForRun(next.runId).length, 1);
 assert.equal(owned.sourceActivationId, phase === 'final' ? f.review.activationId : recovery);
 assert.equal(owned.deliveryPhase, phase);
 assert.equal(f.read(f.review).state, 'superseded');
});
