import { createHash } from 'node:crypto';
import { CapabilityPolicyStore, stableJson, type AgentStore, type AssistantTaskStore, type BranchStore } from '@ponderosa/agents';
import { BUILT_IN_CAPABILITIES, CAPABILITY_IDS, resolveCapabilityPolicy, type BranchActivationReviewDto, type DeployBranchRequest } from '@ponderosa/core';
import { assertBranchEditable, validateLocalBranchDeployment } from './branch-deployment-validation.js';
import { normalizeTriggerSourceConfig } from './branch-trigger-service.js';
import { activeChatResourceOwner } from './branch-resource-owner.js';

type Context = { store: AgentStore; branches: BranchStore; engineAvailable?(id:string):boolean };
type Owner = Parameters<AssistantTaskStore['get']>[0];
type Pins = { branchId: string; versionId: string; bindingRevisionId: string };

export function reviewedAssistantBranch(context:Context, pins:Pins, assistantId:string, runId?:string, allowOrdinary = false) {
  const {store,branches}=context;
  const branch=branches.getBranch(pins.branchId);
  const draft=branches.assistantDraft(pins.branchId);
  if(!branch||branch.enabled||(!draft&&!allowOrdinary)||draft&&(draft.assistantAgentId!==assistantId||draft.definition)||
    !pins.versionId||!pins.bindingRevisionId||branch.versionId!==pins.versionId||branch.bindingRevisionId!==pins.bindingRevisionId||
    !store.sqlite.prepare('SELECT 1 FROM branches WHERE id=? AND deleting=0').get(branch.id))
    throw new Error('Review the current published, inactive workflow and binding first.');
  if(!activeChatResourceOwner(store,'agent',assistantId))throw new Error('The draft Assistant is unavailable.');
  assertBranchEditable(store,branch.id);
  const definition=branches.version(branch.id,branch.versionId)!.definition;
  const bindings=branches.bindingRevision(branch.id,branch.bindingRevisionId)!;
  const input:DeployBranchRequest={chatId:branch.chatId,branchId:branch.id,expectedVersionId:branch.versionId,
    expectedDraftRevision:draft?.revision,definition,bindings,idempotencyKey:'review-assistant-draft'};
  const trigger=validateLocalBranchDeployment(context,input);
  const policies=new CapabilityPolicyStore(store.sqlite);
  const source=policies.resolveForAgent(assistantId,runId);
  const destination=policies.resolveForBranch(branch.id);
  const restrictions=[...new Set([...source.restrictedCapabilityIds,...destination.restrictedCapabilityIds])].sort();
  const required:string[]=[CAPABILITY_IDS.workspaceRead,CAPABILITY_IDS.workspaceStartWork];
  if(definition.steps.some(step=>step.kind==='script'))required.push(CAPABILITY_IDS.scripts,CAPABILITY_IDS.filesystemWrite);
  if(definition.steps.some(step=>step.kind==='action'))required.push(CAPABILITY_IDS.notifications);
  if(definition.steps.some(step=>step.kind==='agent'&&'templateRef' in step.target))required.push(CAPABILITY_IDS.managedAgentCreate);
  const delegates=definition.steps.some(step=>step.kind==='agent'||step.kind==='branch_call')||
    [definition.policy.failure,...definition.steps.map(step=>step.failure)].some(failure=>failure?.action==='recover');
  if(definition.steps.some(step=>step.kind==='branch_call'))required.push(CAPABILITY_IDS.branchCalls);
  if(required.some(id=>restrictions.includes(id))||
    delegates&&source.restrictedCapabilityIds.some(id=>!destination.restrictedCapabilityIds.includes(id)))
    throw new Error('Current Assistant or workflow restrictions prevent these actions.');

  const agents=Object.values(bindings.agents).map(id=>{
    const agent=store.getAgent(id);
    if(!agent||!activeChatResourceOwner(store,'agent',id))throw new Error('A bound Agent is unavailable.');
    return {id,name:agent.title,engine:agent.activeEngine,root:agent.workingCopy.rootPath,policy:policies.resolveForAgent(id)};
  });
  const calls=Object.values(bindings.branches??{}).map(id=>{
    const called=branches.getBranch(id);
    if(!called?.enabled||!called.versionId||!store.sqlite.prepare('SELECT 1 FROM branches WHERE id=? AND deleting=0').get(id))
      throw new Error('A called workflow is unavailable.');
    return {id,name:called.name,versionId:called.versionId,bindingRevisionId:called.bindingRevisionId,policy:policies.resolveForBranch(id)};
  });
  const sourceKind=definition.trigger.kind;
  const live=branches.trigger(branch.id);
  const automatic=sourceKind!=='manual'&&Boolean(draft ? bindings.triggers?.[definition.trigger.configRef]?.enabled : live?.enabled);
  if(draft&&live?.enabled||sourceKind!=='manual'&&(!trigger||live?.sourceKind!==sourceKind))
    throw new Error('The inactive trigger changed.');
  const grants=[
    ...agents.map(agent=>'Agent: '+agent.name+' ('+agent.engine+') · '+agent.root),
    ...calls.map(call=>'Workflow: '+call.name),
    ...Object.values(bindings.directories).map(path=>'Working directory: '+path),
    ...Object.values(bindings.engines??{}).map(engine=>'Template engine: '+engine),
    ...(definition.steps.some(step=>step.kind==='agent'||step.kind==='script')?['Agents and scripts use the Engine host account with the current restrictions.']:[]),
  ];
  const results=['Workflow execution history',
    ...(definition.steps.some(step=>step.kind==='action'||step.kind==='human_gate')?['Branches notifications and human decisions when configured']:[]),
    ...(definition.steps.some(step=>step.kind==='agent')?['The bound Agent Chat or temporary execution Chat']:[]),
  ];
  const actions=[...new Set(definition.steps.map(step=>step.kind==='action'?step.action:
    {agent:'Agent work',branch_call:'Call workflow',script:'Run script',human_gate:'Request human approval'}[step.kind]))];
  const labels=restrictions.map(id=>BUILT_IN_CAPABILITIES.find(entry=>entry.id===id)?.label??id);
  const policyRevisions=[source,destination,...agents.map(agent=>agent.policy),...calls.map(call=>call.policy)]
    .map(policy=>policy.layers.map(layer=>policies.get(layer.scopeKind,layer.scopeId)?.revision??0));
  // The applying Run rechecks its own policy. Only its ephemeral identity is outside the review.
  const reviewedSource=runId ? resolveCapabilityPolicy(source.layers.map(layer=>
    layer.scopeKind==='run' ? {...layer,scopeId:''} : layer)) : source;
  const reviewHash=createHash('sha256').update(stableJson({pins,draftRevision:draft?.revision,triggerId:live?.id,
    sourceConfig:trigger?.sourceConfig,automatic,configuration:branches.configuration(branch.id),
    configurationRevision:store.sqlite.prepare('SELECT configuration_revision FROM branches WHERE id=?').pluck().get(branch.id),
    source:reviewedSource,destination,agents,calls,policyRevisions})).digest('hex');
  const review:BranchActivationReviewDto={reviewHash,versionId:branch.versionId,bindingRevisionId:branch.bindingRevisionId,
    sourceKind,sourceConfig:trigger?.sourceConfig,automatic,actions,grants,restrictions:labels,results};
  return { branch, review };
}

export function activateAssistantBranch(context:Context,pins:Pins,assistantId:string,reviewHash:string,runId?:string,allowOrdinary=false) {
  return context.branches.unitTransaction(()=>{
    const {branch,review}=reviewedAssistantBranch(context,pins,assistantId,runId,allowOrdinary);
    if(review.reviewHash!==reviewHash)throw new Error('Workflow, bindings or access changed. Review again before enabling.');
    if(branch.assistantDraftRevision===undefined){
      context.branches.setEnabled(branch.id,true);
      return context.branches.getBranch(branch.id)!;
    }
    const normalized=review.automatic&&review.sourceKind!=='manual'
      ? normalizeTriggerSourceConfig(review.sourceKind,review.sourceConfig!) : undefined;
    return context.branches.activateAssistantDraft(branch.id,branch,review.automatic,
      normalized&&{sourceConfig:normalized.config,nextFireAt:normalized.nextFireAt});
  }).immediate();
}

export function testAssistantBranch(context:Context,tasks:AssistantTaskStore,owner:Owner,pins:Pins,taskId:string,key:string,input:string,runId?:string) {
  return context.branches.unitTransaction(()=>{
    const task=tasks.get(owner,taskId);
    if(!task||!['open','waiting'].includes(task.state))throw new Error('An active task owned by this Assistant is required.');
    reviewedAssistantBranch(context,pins,owner.agentId,runId);
    const execution=context.branches.testAssistantDraft(pins.branchId,key,input,pins.versionId,pins.bindingRevisionId,
      {agentId:owner.agentId,taskId,runId});
    const target={kind:'execution',id:execution.id,branchId:pins.branchId,versionId:pins.versionId} as const;
    const watch=task.watches.find(watch=>watch.target.kind==='execution'&&watch.target.id===execution.id&&watch.event==='terminal')
      ?? tasks.watch(owner,taskId,{target,event:'terminal',commitment:'follow_through'});
    return {execution,watch};
  }).immediate();
}
