import type Database from 'better-sqlite3';
import type {BranchBindings,BranchDefinition} from '@ponderosa/core';
import {payloadHash} from './coordination-v3-canonical-json.js';

type ResidentOwner = {agentId:string;projectId:string;conversationId:string;executionId:string;stepExecutionId:string;requiresUserCommunication:boolean};
type OwnerPins = Omit<ResidentOwner,'requiresUserCommunication'> & {stepId:string; definitionJson:string;definitionHash:string;bindingsJson:string;bindingsHash:string};

/** Only an ordinary resident bound to the waiting execution can own a generationless result. */
export function persistentBranchResultOwner(db:Database.Database,requestId:string):ResidentOwner|undefined {
 const pins=db.prepare(`SELECT a.id AS agentId,c.project_id AS projectId,c.id AS conversationId,
   e.id AS executionId,s.id AS stepExecutionId,s.step_id AS stepId,
   v.definition_json AS definitionJson,v.content_hash AS definitionHash,
   b.bindings_json AS bindingsJson,b.content_hash AS bindingsHash
  FROM coordination_requests r
  JOIN branch_attempts t ON t.request_id=r.id AND r.id='branch:'||t.id
  JOIN branch_step_executions s ON s.id=t.step_execution_id
  JOIN branch_paths p ON p.id=s.path_id AND p.execution_id=s.execution_id AND p.step_execution_id=s.id
  JOIN branch_executions e ON e.id=s.execution_id
  JOIN branches branch ON branch.id=e.branch_id AND branch.deleting=0
  JOIN branch_versions v ON v.id=e.version_id AND v.branch_id=e.branch_id
  JOIN branch_bindings b ON b.id=e.binding_revision_id AND b.branch_id=e.branch_id
  JOIN agents a ON a.id=r.recipient_agent_id AND a.project_id=r.project_id AND a.conversation_id=r.conversation_id
  JOIN conversations c ON c.id=a.conversation_id AND c.project_id=a.project_id
   AND c.branch_id=e.branch_id AND c.branch_execution_id IS NULL
  WHERE r.id=? AND r.state IN ('open','in_progress') AND r.requester_agent_id IS NULL
   AND e.state IN ('queued','running','waiting') AND e.cancel_requested=0
   AND p.state IN ('active','waiting') AND s.state='waiting' AND t.state='waiting'
   AND t.purpose='step' AND t.cancel_requested=0
   AND a.deleted_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM branch_attempts newer WHERE newer.step_execution_id=s.id AND newer.number>t.number)
   AND NOT EXISTS (SELECT 1 FROM branch_resources resource WHERE resource.step_execution_id=s.id OR resource.chat_id=c.id)
   AND NOT EXISTS (SELECT 1 FROM branch_resource_members m WHERE m.agent_id=a.id)
   AND NOT EXISTS (SELECT 1 FROM project_deletion_pending d WHERE d.project_id=c.project_id)
   AND NOT EXISTS (SELECT 1 FROM conversation_deletion_receipts d WHERE d.conversation_id=c.id)
   AND NOT EXISTS (SELECT 1 FROM chat_archives x WHERE x.conversation_id=c.id AND x.archived_at IS NOT NULL)
   AND NOT EXISTS (SELECT 1 FROM agent_deletion_pending d WHERE d.agent_id=a.id)
   AND NOT EXISTS (SELECT 1 FROM branch_installation_resources x WHERE x.local_id IN (a.id,c.id) AND x.state!='active')`)
  .get(requestId) as OwnerPins|undefined;
 if(!pins)return;
 const {definitionJson,definitionHash,bindingsJson,bindingsHash,stepId,...owner}=pins;
 try {
  const definition=JSON.parse(definitionJson) as BranchDefinition;
  const bindings=JSON.parse(bindingsJson) as BranchBindings;
  if(payloadHash(definition)!==definitionHash||payloadHash(bindings)!==bindingsHash)return;
  const step=definition.steps.find(node=>node.id===stepId);
  if(step?.kind==='agent'&&step.target.kind==='persistent_agent'&&
     step.jobHandling!=='copy'&&step.jobHandling!=='steer'&&Object.hasOwn(bindings.agents,step.target.ref)&&
     bindings.agents[step.target.ref]===owner.agentId)return {...owner,requiresUserCommunication:step.requireUserCommunication===true};
 }catch {
  // Corrupt or absent pins leave the saved result for review.
 }
}
