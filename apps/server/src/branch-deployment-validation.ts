import { realpathSync, statSync } from 'node:fs';
import { resolveBranchParameterReferences, interpolateBranchText, stableJson, validateBranchBindings,
  validateBranchConfiguration, validateBranchDefinition, type AgentStore, type BranchStore } from '@ponderosa/agents';
import { BranchValidationError, type DeployBranchRequest } from '@ponderosa/core';
import { normalizeTriggerSourceConfig } from './branch-trigger-service.js';
import { triggerSourceConfig } from './branch-trigger-config.js';

export function assertBranchEditable(store: AgentStore, id: string): void {
  if (store.sqlite.prepare("SELECT 1 FROM branch_installation_plans WHERE branch_id=? AND state IN ('applying','canceling')").get(id)) {
    throw new Error('An installation update is applying; wait for it to finish');
  }
}

export function validateLocalBranchDeployment(context: { branches: BranchStore; store: AgentStore; engineAvailable?(id: string): boolean }, input:DeployBranchRequest,configuration?:import('@ponderosa/core').BranchConfiguration,packageInstall=false){
  const { branches, store } = context;
  input={...input,definition:validateBranchDefinition(input.definition)};
  input.bindings=validateBranchBindings(input.bindings,input.definition);
  if(input.chatId)throw new Error('Branch ownership is independent of a working Chat');
  const branch=input.branchId&&branches.getBranch(input.branchId);
  if(!branch || !input.branchId)throw new Error('Create a Branch before publishing its definition');
  const previousConfiguration=branches.configuration(input.branchId);
  configuration??=validateBranchConfiguration({parameters:Object.fromEntries(Object.entries(previousConfiguration.parameters).filter(([key])=>input.definition.parameters?.[key]?.type!=='secret'&&input.definition.parameters?.[key])),limits:previousConfiguration.limits,checkpointMode:previousConfiguration.checkpointMode,secretBindings:Object.fromEntries(Object.entries(previousConfiguration.secretBindings??{}).filter(([key])=>input.definition.parameters?.[key]?.type==='secret'))},input.definition);
  for(const step of input.definition.steps)if(step.kind==='script') {
    const directory=input.bindings.directories[step.cwdRef];
    const prefix=`Branch "${input.definition.name}" · Script "${step.label??step.id}": `;
    if(!directory?.trim())throw new BranchValidationError(prefix+'Working directory is required. Choose an existing directory or use "." for the Engine’s current directory.', {nodeId:step.id,section:'advanced',field:'cwdRef'});
    try {if(!statSync(realpathSync(interpolateBranchText(directory,input.definition,configuration))).isDirectory())throw new Error();}
    catch {throw new BranchValidationError(prefix+'Working directory does not resolve to an accessible directory on this Engine. Check the path and permissions.', {nodeId:step.id,section:'advanced',field:'cwdRef'});}
  }
  for(const agentId of Object.values(input.bindings.agents)){
    const agent=store.getAgent(agentId),chat=agent?.conversationId?store.getConversation(agent.conversationId):undefined;
    if(!chat || chat.branchId!==input.branchId || chat.executionId){
      const step=input.definition.steps.find(step=>step.kind==='agent'&&'ref'in step.target&&input.bindings.agents[step.target.ref]===agentId);
      const recovery=input.definition.steps.find(step=>step.failure?.action==='recover'&&input.bindings.agents[step.failure.agentRef]===agentId);
      throw new BranchValidationError('Persistent Agents must belong to a persistent Chat in this Branch', {nodeId:step?.id??recovery?.id,section:step?'task':recovery?'failure':'settings',field:step?'target':'failure.agentRef'});
    }
  }
  if(!packageInstall || branch.enabled){
    const checkRecovery=(policy:import('@ponderosa/core').BranchFailurePolicy|undefined,nodeId?:string)=>{
      if(policy?.action!=='recover')return;
      const issue=branches.workflowDispatchIssue(store.getAgent(input.bindings.agents[policy.agentRef]??'')?.activeEngine);
      if(issue)throw new BranchValidationError(issue,{nodeId,section:nodeId?'failure':'settings',field:'failure.agentRef'});
    };
    checkRecovery(input.definition.policy.failure);
    for(const step of input.definition.steps){
      checkRecovery(step.failure,step.id);
      if(step.kind!=='agent')continue;
      const target=step.target;
      if('ref' in target){
        const issue=branches.workflowDispatchIssue(store.getAgent(input.bindings.agents[target.ref]??'')?.activeEngine);
        if(issue)throw new BranchValidationError(issue,{nodeId:step.id,section:'task',field:'target'});
      }else for(const member of input.definition.templates?.[target.templateRef]?.agents??[]){
        const issue=branches.workflowDispatchIssue(input.bindings.engines?.[member.engine]);
        if(issue)throw new BranchValidationError(issue,{nodeId:step.id,section:'agent_setup',field:'engine',templateMemberRef:member.ref});
      }
    }
  }
  for(const step of input.definition.steps)if(step.kind==='branch_call' && !branches.getBranch(input.bindings.branches?.[step.branchRef]??''))throw new BranchValidationError(`Branch "${input.definition.name}" · Step "${step.label??step.id}": Called Branch is missing or unavailable. Choose an existing Branch.`, {nodeId:step.id,section:'task',field:'branchRef'});
  for(const template of Object.values(input.definition.templates??{}))for(const member of template.agents){const engine=input.bindings.engines?.[member.engine];if(!engine||(context.engineAvailable&&!context.engineAvailable(engine))){const step=input.definition.steps.find(step=>step.kind==='agent'&&'templateRef'in step.target&&input.definition.templates?.[step.target.templateRef]===template);throw new BranchValidationError('Template engine is unavailable',{nodeId:step?.id,section:'agent_setup',field:'engine',templateMemberRef:member.ref});}}
  if(input.definition.trigger.kind==='manual')return undefined;
  const local=input.bindings.triggers?.[input.definition.trigger.configRef];if(!local)throw new Error('Local trigger configuration is required');
  const parsed = triggerSourceConfig(input.definition.trigger.kind, resolveBranchParameterReferences(local.sourceConfig, input.definition, configuration));
  const current = branches.trigger(input.branchId);
  const previous = branches.localConfiguration(input.branchId)?.triggers?.[input.definition.trigger.configRef];
  if (input.definition.trigger.kind === 'schedule' && 'scheduleKind' in parsed && parsed.scheduleKind === 'once') {
    const saved = current?.sourceConfig;
    if (current?.sourceKind !== 'schedule' || !saved || !('scheduleKind' in saved) ||
        saved.scheduleKind !== 'once' || Date.parse(saved.at) !== Date.parse(parsed.at)) {
      if (packageInstall) {
        const normalized = normalizeTriggerSourceConfig('schedule', parsed);
        return { sourceConfig: normalized.config, nextFireAt: normalized.nextFireAt, resetSchedule: true };
      }
      throw new BranchValidationError('Choose Start manually or a recurring schedule before publishing.', { section: 'settings', field: 'trigger' });
    }
    return { sourceConfig: saved, nextFireAt: current.nextFireAt, resetSchedule: false, enabledOverride: local.enabled && current.enabled };
  }
  const same = current?.sourceKind === input.definition.trigger.kind && previous &&
    stableJson(previous.sourceConfig) === stableJson(local.sourceConfig) && stableJson(current.sourceConfig) === stableJson(parsed);
  const cadence = (value: import('@ponderosa/core').TriggerSourceConfig) => {
    const { whenRunning, ...timing } = value as import('@ponderosa/core').TriggerSourceConfig & { whenRunning?: string };
    return timing;
  };
  const sameCadence = current?.sourceKind === 'schedule' && input.definition.trigger.kind === 'schedule' && previous &&
    stableJson(cadence(previous.sourceConfig)) === stableJson(cadence(local.sourceConfig)) &&
    stableJson(cadence(current.sourceConfig)) === stableJson(cadence(parsed));
  const keepSchedule = (same || sameCadence) && previous && (previous.enabled === local.enabled || !local.enabled);
  const normalized = keepSchedule ? { config: same ? current!.sourceConfig : parsed, nextFireAt: current!.nextFireAt } :
    normalizeTriggerSourceConfig(input.definition.trigger.kind, parsed);
  return { sourceConfig: normalized.config, nextFireAt: normalized.nextFireAt, resetSchedule: !keepSchedule,
    ...(keepSchedule ? { enabledOverride: local.enabled ? current!.enabled : false } : {}) };
}
