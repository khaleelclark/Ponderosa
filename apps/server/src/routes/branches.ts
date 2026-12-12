import type { DecisionDto } from "@ponderosa/core";
import {nextIntervalTime} from "@ponderosa/core";
import {localMemoryFor} from '../local-memory.js';
import {packageExportDownloads,workingFolderOmissions} from '../package-export-downloads.js';
import {BranchIssuedGroupDestinationService} from '../branch-issued-group-destination.js';
import {BranchIssuedDestinationService} from '../branch-issued-destination.js';
import {BranchDisclosureReviewService} from '../branch-disclosure-review.js';
import type {BranchResourceService} from '../branch-resource-service.js';
import type {OutputAgentApps} from '../output-agent-apps.js';
import {BRANCH_INSTALLATION_HOLD_UNTIL,BRANCH_INSTALLATION_RETRY_READY_SQL,describeBranchDeletionFailure,BranchImportFolderError,type BranchInstallationService} from '../branch-installation-service.js';
import type {ChatCreator} from './projects.js';
import { normalizeTriggerSourceConfig, type BranchTriggerSourceService } from '../branch-trigger-service.js';
import { triggerSourceConfig } from '../branch-trigger-config.js';
import { realpathSync, statSync } from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {validatedObject,exactObjectFields} from '../object-validation.js';
import { branchDeletionErrorResourceId, readBranchRunCounts, workspaceRecencyCte, exportBranchPackage, importBranchPackage, stableJson, validateBranchDefinition, validateBranchBindings, validateBranchConfiguration, resolveBranchParameterReferences, interpolateBranchText, type CoordinationV3Store, type AgentStore, type BranchStore, type WorkspaceStore } from '@ponderosa/agents';
import { BranchValidationError, FULL_PACKAGE_EXPORT_WARNING, AGENT_PACKAGE_MAX_BYTES,AGENT_PACKAGE_METADATA_MAX_BYTES,type BranchGateResolution, type BranchHomeDto, type BranchIntervention, type CreateBranchRequest, type DeployBranchRequest, type WorkspacePreferencesDto } from '@ponderosa/core';
import {activeChatResourceOwner} from '../branch-resource-owner.js';
import {previewBranchExecutionActions,previewBranchExecutionDetail} from '../branch-detail-preview.js';
import {readPublishedBranchResult} from '../branch-result-publication.js';
import {branchOperationalSummary, type ProviderIntakeStatus} from '../branch-operations.js';
import {activeChatProductSql,activeAgentProductSql} from '@ponderosa/agents';
import {sqliteCollectionGeneration,StaleCollectionCursorError,sqliteCollectionPage,applyCollectionPageHeaders,sendCollectionPageError,type CollectionQuery} from '../collection-page.js';
import {parseTokenUsageRange} from '../token-usage.js';
import {resolveBranchAttention} from '../branch-attention.js';
import {jobRadarOperatorOrigin} from '../job-radar-service.js';
import {resolveBranchDiagnostic} from '../branch-diagnostic.js';
import {workspaceNotificationPage} from './notifications.js';

export function registerBranchRoutes(app: FastifyInstance, context: { dataDir?:string; coordination:CoordinationV3Store;resources:BranchResourceService;outputApps:OutputAgentApps; branches: BranchStore; installations:BranchInstallationService; store: AgentStore; workspace:WorkspaceStore; sources: BranchTriggerSourceService;createChat:ChatCreator; engineAvailable?(id:string):boolean; providerStatus?(id:string):Promise<ProviderIntakeStatus|undefined>; deploymentAdmission?: Parameters<typeof branchOperationalSummary>[6]; preferences?():WorkspacePreferencesDto; refreshAppApproval?(decision:DecisionDto):Promise<DecisionDto>; notify(): void }): void {
  const { branches, store, sources, notify } = context;
  // These routes inherit the existing operator-only request hook. Agent capability
  // tokens cannot turn Branch read access into private historical Request access.
  const hostArtifactGrant=(projectId:string,artifactId:string,recipientAgentId:string)=>store.operatorCanReadProjectArtifact(projectId,artifactId)&&store.agentCanReadProjectArtifact(projectId,artifactId,recipientAgentId);
  const disclosures=new BranchDisclosureReviewService(store,branches,context.coordination,(executionId,checkpointId,expectedHash)=>context.resources.verifyHistoricalCustody(executionId,checkpointId,expectedHash),false,receipt=>context.resources.destinationPackageEngine().readCheckpoint(receipt));
  const destinations=new BranchIssuedDestinationService(store,branches,context.coordination,disclosures,()=>context.resources.destinationPackageEngine(),context.createChat);
  const groups=new BranchIssuedGroupDestinationService(store,branches,context.coordination,()=>context.resources.destinationPackageEngine(),async(chatId,fresh)=>{const memory=localMemoryFor(app);if(memory)await (fresh?memory.provisionNewChat(chatId):memory.verifyChat(chatId));},chatId=>{localMemoryFor(app)?.reserveNewChat(chatId);});
  const groupPath='/api/branches/:id/executions/:executionId/destination-groups';
  type GroupParams={id:string;executionId:string;admissionId:string};
  app.get<{Querystring:{kind:'captures'|'admissions';limit?:string;cursor?:string}}>('/api/branches/destination-groups/discovery',(request,reply)=>{
    try{return groups.discover({kind:request.query.kind,limit:request.query.limit===undefined?undefined:Number(request.query.limit),cursor:request.query.cursor});}
    catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:GroupParams}>(groupPath+'/tree-captures',(request,reply)=>{
    try{const p=request.params;return groups.discoverTreeCaptures(p.id,p.executionId);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:GroupParams}>(groupPath+'/tree-capture-preview',(request,reply)=>{
    try{const p=request.params;return groups.previewTreeCapture(p.id,p.executionId);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:GroupParams;Querystring:{commandKey:string}}>(groupPath+'/tree-capture',(request,reply)=>{
    try{const p=request.params;return groups.treeCaptureStatus(p.id,p.executionId,request.query.commandKey);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Params:GroupParams;Body:unknown}>(groupPath+'/tree-capture',async(request,reply)=>{
    try{const p=request.params,body=validatedObject(request.body,'Issued tree capture');exactObjectFields(body,['commandKey','reviewHash','versionId'],'Issued tree capture');
      if(typeof body.commandKey!=='string'||typeof body.reviewHash!=='string'||typeof body.versionId!=='string')throw Error('Exact tree command and preview required');
      const result=await groups.captureTree(p.id,p.executionId,body.commandKey,{reviewHash:body.reviewHash,versionId:body.versionId});notify();return result;
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:GroupParams}>(groupPath+'/capture-preview',(request,reply)=>{
    try{return groups.previewCapture(request.params.id,request.params.executionId);}
    catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:GroupParams;Querystring:{commandKey:string}}>(groupPath+'/capture',(request,reply)=>{
    try{const p=request.params;return groups.captureStatus(p.id,p.executionId,request.query.commandKey);}
    catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Params:GroupParams;Body:unknown}>(groupPath+'/capture',async(request,reply)=>{
    try{const p=request.params,body=validatedObject(request.body,'Issued group capture');exactObjectFields(body,['commandKey','reviewHash','versionId'],'Issued group capture');
      if(typeof body.commandKey!=='string'||typeof body.reviewHash!=='string'||typeof body.versionId!=='string')throw Error('Exact capture command and preview required');const result=await groups.capture(p.id,p.executionId,body.commandKey,{reviewHash:body.reviewHash,versionId:body.versionId});notify();return result;
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:GroupParams;Querystring:{commandKey:string}}>(groupPath,(request,reply)=>{
    try{const p=request.params;if(typeof request.query.commandKey!=='string')throw Error('Exact group command key required');return groups.inspect(p.id,p.executionId,request.query.commandKey);}
    catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Params:GroupParams;Body:unknown}>(groupPath,async(request,reply)=>{
    try{const p=request.params,body=validatedObject(request.body,'Issued group destination');exactObjectFields(body,['commandKey','checkpointId','expectedHash','reconcileEffects','accessSettingsResolution'],'Issued group destination');
      const result=await groups.prepare(p.id,p.executionId,body as unknown as import('@ponderosa/core').BranchIssuedDestinationInput);notify();return result;
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Params:GroupParams;Body:unknown}>(groupPath+'/admit',async(request,reply)=>{
    try{const p=request.params,body=validatedObject(request.body,'Issued group admission');exactObjectFields(body,['commandKey','reviewHash'],'Issued group admission');
      if(typeof body.commandKey!=='string'||typeof body.reviewHash!=='string')throw Error('Exact group command/review required');const result=await groups.admit(p.id,p.executionId,body.commandKey,body.reviewHash);notify();return result;
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:GroupParams;Querystring:{commandKey?:string}}>(groupPath+'/:admissionId/disclosure',async(request,reply)=>{
    try{const p=request.params;return request.query.commandKey!==undefined?groups.disclosures.readCommand(p.id,p.executionId,p.admissionId,request.query.commandKey):await groups.disclosures.prepare(p.id,p.executionId,p.admissionId);}
    catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Params:GroupParams;Body:unknown}>(groupPath+'/:admissionId/disclosure',async(request,reply)=>{
    try{const p=request.params,body=validatedObject(request.body,'Human group disclosure');exactObjectFields(body,['commandKey','action','reviewHash','expectedRevision'],'Human group disclosure');return await groups.disclosures.choose(p.id,p.executionId,p.admissionId,body as unknown as import('@ponderosa/core').BranchDisclosureChoice);}
    catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:{executionId:string}}>('/api/branch-executions/:executionId/shared-state',(request,reply)=>{
    try{return branches.sharedState(request.params.executionId);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  const destinationPath='/api/branches/:id/executions/:executionId/destinations';
  type DestinationParams={id:string;executionId:string};
  app.get<{Params:DestinationParams;Querystring:{commandKey?:string}}>(destinationPath,(request,reply)=>{
    try{const p=request.params;return request.query.commandKey!==undefined?destinations.inspect(p.id,p.executionId,request.query.commandKey):destinations.list(p.id,p.executionId);}
    catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Params:DestinationParams;Body:unknown}>(destinationPath,async(request,reply)=>{
    try{const p=request.params,body=validatedObject(request.body,'Issued destination preparation');
      exactObjectFields(body,['commandKey','checkpointId','expectedHash','reconcileEffects','accessSettingsResolution','historicalReviewHash'],'Issued destination preparation');
      const result=await destinations.prepare(p.id,p.executionId,body as unknown as import('@ponderosa/core').BranchIssuedDestinationInput);notify();return result;
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Params:DestinationParams;Body:unknown}>(destinationPath+'/admit',async(request,reply)=>{
    try{const p=request.params,body=validatedObject(request.body,'Issued destination admission');
      exactObjectFields(body,['commandKey','reviewHash'],'Issued destination admission');
      if(typeof body.commandKey!=='string'||typeof body.reviewHash!=='string')throw Error('Exact destination command and human review hash required');
      const result=await destinations.admit(p.id,p.executionId,body.commandKey,body.reviewHash);notify();return result;
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  const disclosurePath='/api/branches/:id/executions/:executionId/destinations/:admissionId/disclosure';
  type DisclosureParams={id:string;executionId:string;admissionId:string};
  app.get<{Params:DisclosureParams;Querystring:{commandKey?:string}}>(disclosurePath,async(request,reply)=>{
    try{const p=request.params;
      return request.query.commandKey!==undefined?disclosures.readCommand(p.id,p.executionId,p.admissionId,request.query.commandKey)
        :await disclosures.prepare(p.id,p.executionId,p.admissionId);
    }catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Disclosure review unavailable'});}
  });
  app.post<{Params:DisclosureParams;Body:unknown}>(disclosurePath,async(request,reply)=>{
    try{const p=request.params,body=validatedObject(request.body,'Human disclosure choice');
      exactObjectFields(body,['commandKey','action','reviewHash','expectedRevision'],'Human disclosure choice');
      const result=await disclosures.choose(p.id,p.executionId,p.admissionId,body as unknown as import('@ponderosa/core').BranchDisclosureChoice);
      return result;
    }catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Human disclosure choice refused'});}
  });
  // Explicit operator selection; no automatic retirement of historical checkpoints.
  app.post<{Body:import('@ponderosa/core').BranchCustodyReviewInput}>('/api/lifecycle/branch-custody/review',(request,reply)=>{
    try{const body=validatedObject(request.body,'Branch custody review');exactObjectFields(body,['source'],'Branch custody review');
      return store.sqlite.transaction(()=>branches.custodyLifecycle.inspect(body.source as import('@ponderosa/core').CheckpointPackageSource))();
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Body:import('@ponderosa/core').BranchCustodyCheckpointRetirementInput}>('/api/lifecycle/branch-custody/retire-checkpoints',(request,reply)=>{
    try{const body=validatedObject(request.body,'Branch checkpoint retirement');exactObjectFields(body,['source','commandKey','expectedRevision','checkpoints'],'Branch checkpoint retirement');
      if(typeof body.commandKey!=='string'||typeof body.expectedRevision!=='string'||!Array.isArray(body.checkpoints)||body.checkpoints.length>128)throw Error('Exact bounded checkpoint selection required');
      for(const checkpoint of body.checkpoints){const cp=validatedObject(checkpoint,'Checkpoint');exactObjectFields(cp,['id','sha256'],'Checkpoint');}
      const input=request.body;return branches.custodyLifecycle.retireCheckpoints(input.source,{commandKey:input.commandKey,expectedRevision:input.expectedRevision,checkpoints:input.checkpoints});
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  const assertEditable=(id:string)=>{
    if(store.sqlite.prepare("SELECT 1 FROM branch_installation_plans WHERE branch_id=? AND state IN ('applying','canceling')").get(id))throw new Error('An installation update is applying; wait for it to finish');
  };
  const publicSettings=(id:string)=>{
    const {secretBindings,...configuration}=branches.configuration(id);
    const row=store.sqlite.prepare('SELECT configuration_revision revision FROM branches WHERE id=?').get(id) as {revision:number};
    return {...row,configuration,secretStatus:Object.fromEntries(Object.keys(secretBindings??{}).map(key=>[key,'configured']))};
  };
  function validateLocal(input:DeployBranchRequest,configuration?:import('@ponderosa/core').BranchConfiguration,allowPackagedOnce=false){
    input={...input,definition:validateBranchDefinition(input.definition)};
    input.bindings=validateBranchBindings(input.bindings,input.definition);
    if(input.chatId)throw new Error('Branch ownership is independent of a working Chat');
    if(!input.branchId || !branches.getBranch(input.branchId))throw new Error('Create a Branch before publishing its definition');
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
    for(const step of input.definition.steps)if(step.kind==='branch_call' && !branches.getBranch(input.bindings.branches?.[step.branchRef]??''))throw new BranchValidationError(`Branch "${input.definition.name}" · Step "${step.label??step.id}": Called Branch is missing or unavailable. Choose an existing Branch.`, {nodeId:step.id,section:'task',field:'branchRef'});
    for(const template of Object.values(input.definition.templates??{}))for(const member of template.agents){const engine=input.bindings.engines?.[member.engine];if(!engine||(context.engineAvailable&&!context.engineAvailable(engine))){const step=input.definition.steps.find(step=>step.kind==='agent'&&'templateRef'in step.target&&input.definition.templates?.[step.target.templateRef]===template);throw new BranchValidationError('Template engine is unavailable',{nodeId:step?.id,section:'agent_setup',field:'engine',templateMemberRef:member.ref});}}
    if(input.definition.trigger.kind==='manual')return undefined;
    const local=input.bindings.triggers?.[input.definition.trigger.configRef];if(!local)throw new Error('Local trigger configuration is required');
        const parsed = triggerSourceConfig(input.definition.trigger.kind, resolveBranchParameterReferences(local.sourceConfig,input.definition,configuration));
        const current = input.branchId ? branches.trigger(input.branchId) : undefined;
        const previous = input.branchId ? branches.localConfiguration(input.branchId)?.triggers?.[input.definition.trigger.configRef] : undefined;
        if(input.definition.trigger.kind==='schedule'&&'scheduleKind'in parsed&&parsed.scheduleKind==='once'){
          const saved=current?.sourceConfig;
          if(current?.sourceKind!=='schedule'||!saved||!('scheduleKind'in saved)||saved.scheduleKind!=='once'||Date.parse(saved.at)!==Date.parse(parsed.at)){
            if(allowPackagedOnce){
              const normalized=normalizeTriggerSourceConfig('schedule',parsed);
              return {sourceConfig:normalized.config,nextFireAt:normalized.nextFireAt,resetSchedule:true};
            }
            throw new BranchValidationError('Choose Start manually or a recurring schedule before publishing.',{section:'settings',field:'trigger'});
          }
          return {sourceConfig:saved,nextFireAt:current.nextFireAt,resetSchedule:false,enabledOverride:local.enabled&&current.enabled};
        }
        const same = current?.sourceKind === input.definition.trigger.kind && previous && stableJson(previous.sourceConfig) === stableJson(local.sourceConfig) && stableJson(current.sourceConfig)===stableJson(parsed);
        const cadence=(value:import('@ponderosa/core').TriggerSourceConfig)=>{const {whenRunning,...timing}=value as import('@ponderosa/core').TriggerSourceConfig & {whenRunning?:string};return timing};
        const sameCadence=current?.sourceKind==='schedule'&&input.definition.trigger.kind==='schedule'&&previous&&
          stableJson(cadence(previous.sourceConfig))===stableJson(cadence(local.sourceConfig))&&stableJson(cadence(current.sourceConfig))===stableJson(cadence(parsed));
        const keepSchedule = (same||sameCadence) && previous && (previous.enabled === local.enabled || !local.enabled);
        const normalized = keepSchedule ? { config: same?current!.sourceConfig:parsed, nextFireAt: current!.nextFireAt } : normalizeTriggerSourceConfig(input.definition.trigger.kind, parsed);
    return {sourceConfig:normalized.config,nextFireAt:normalized.nextFireAt,resetSchedule:!keepSchedule,...(keepSchedule?{enabledOverride:local.enabled?current!.enabled:false}:{})};
  }
  context.installations.setPublisher((input,configuration)=>{
    const trigger=validateLocal(input,configuration,true);
    return branches.deploy(input,new Date().toISOString(),trigger,configuration);
  },()=>sources.refresh());
  // Provision metadata on first server start, even before the Assistant page is opened.
  // Provider/session work still belongs to the ordinary scheduler after its first due time.
  app.addHook('onReady',async()=>{
    try{await context.outputApps.initialize();}
    catch(error){app.log.error({err:error},'Assistant setup failed; see Assistant settings');}
  });
  app.get('/api/branches/assistant',async()=>context.outputApps.status());
  app.post<{Body:{agentId:string;expectedSpeakerId:string|null}}>('/api/branches/assistant/speaker',async(request,reply)=>{
    try{
      const body=validatedObject(request.body,'Ponderosa speaker');exactObjectFields(body,['agentId','expectedSpeakerId'],'Ponderosa speaker');
      if(typeof body.agentId!=='string'||!body.agentId||(body.expectedSpeakerId!==null&&typeof body.expectedSpeakerId!=='string'))throw Error('Agent and reviewed current speaker are required');
      const result=context.outputApps.moveSpeaker(body.agentId,body.expectedSpeakerId);await sources.refresh();notify();return result;
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Body?:{enabled?:boolean;initialize?:boolean}}>('/api/branches/assistant',async(request,reply)=>{
    try{
      const body=validatedObject(request.body??{},'Assistant settings');exactObjectFields(body,['enabled','initialize'],'Assistant settings');
      if((body.enabled!==undefined&&typeof body.enabled!=='boolean')||(body.initialize!==undefined&&typeof body.initialize!=='boolean'))throw new Error('Invalid Assistant setting');
      const result=body.enabled===false?context.outputApps.disable():await context.outputApps.initialize(body.initialize!==true);
      await sources.refresh();notify();return result;
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:{id:string}}>('/api/branches/output-apps/:id',async(request,reply)=>{
    try{return context.outputApps.get(request.params.id);}catch(error){return reply.code(404).send({error:(error as Error).message});}
  });
  app.put<{Params:{id:string};Body:{enabled:boolean;speaker?:boolean}}>('/api/branches/output-apps/:id',async(request,reply)=>{
    try{
      const body=validatedObject(request.body,'output settings');exactObjectFields(body,['enabled','speaker'],'output settings');
      if(typeof body.enabled!=='boolean'||(body.speaker!==undefined&&typeof body.speaker!=='boolean'))throw new Error('Invalid output designation');
      const app=context.outputApps.designate(request.params.id,body.enabled,body.speaker===true);await sources.refresh();notify();return {app:app??null};
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.put<{Params:{id:string};Body:{expectedVersionId:string;expectedSettingsRevision:string;automatic:boolean;everyMs?:number}}>('/api/branches/output-apps/:id/schedule',async(request,reply)=>{
    try{
      const body=validatedObject(request.body,'output settings');exactObjectFields(body,['expectedVersionId','expectedSettingsRevision','automatic','everyMs'],'schedule settings');
      if(typeof body.expectedVersionId!=='string'||typeof body.expectedSettingsRevision!=='string'||typeof body.automatic!=='boolean'||(body.everyMs!==undefined&&(typeof body.everyMs!=='number'||!Number.isSafeInteger(body.everyMs))))throw new Error('Invalid schedule settings');
      const {automatic,everyMs,expectedVersionId}=body;
      const output=context.outputApps.get(request.params.id),branch=branches.getBranch(output.branchId)!;assertEditable(branch.id);
      if(expectedVersionId!==branch.versionId||body.expectedSettingsRevision!==output.settingsRevision)throw new Error('Workflow changed. Reload settings.');
      const version=branches.version(branch.id,branch.versionId);if(!version)throw new Error('Publish this workflow before changing its schedule');
      const previous=branches.trigger(branch.id),kind=version.definition.trigger.kind;
      if(kind!=='manual'&&previous?.sourceKind!==kind)throw new Error('Workflow trigger is unavailable');
      const schedule=previous?.sourceKind==='schedule'?previous.sourceConfig:undefined;
      if(everyMs!==undefined&&kind!=='manual'&&kind!=='schedule')throw new Error('Event-triggered workflows do not have a timer interval');
      const changeCadence=everyMs!==undefined&&(!schedule||!('everyMs'in schedule)||schedule.everyMs!==everyMs);
      // Toggle the existing intake without publishing a different trigger or cadence.
      // In particular, disabling a past one-time schedule must not revalidate its date.
      store.sqlite.transaction(()=>{
        if(changeCadence){
          if(everyMs!<60_000)throw new Error('Interval must be at least 1 minute.');
          const now=Date.now(),startsAt=new Date(nextIntervalTime(everyMs!,now,now)).toISOString();
          const whenRunning=schedule&&'scheduleKind'in schedule&&schedule.scheduleKind!=='once'?schedule.whenRunning:'update_current';
          const config={scheduleKind:'interval' as const,everyMs:everyMs!,startsAt,...(whenRunning?{whenRunning}:{})};
          normalizeTriggerSourceConfig('schedule',config);
          const ref=version.definition.trigger.kind==='schedule'?version.definition.trigger.configRef:'output_schedule';
          const bindings=branches.localConfiguration(branch.id);if(!bindings)throw new Error('Workflow bindings are unavailable');
          const input:DeployBranchRequest={chatId:'',branchId:branch.id,expectedVersionId:expectedVersionId,idempotencyKey:randomUUID(),definition:{...version.definition,trigger:{kind:'schedule',configRef:ref}},bindings:{...bindings,triggers:{...bindings.triggers,[ref]:{sourceConfig:config,enabled:automatic}}}};
          branches.deploy(input,new Date().toISOString(),validateLocal(input));
        }else if(previous){
          const normalized=automatic&&!previous.enabled?normalizeTriggerSourceConfig(previous.sourceKind,previous.sourceConfig):undefined;
          branches.triggers.updateTriggerDefinition(previous.id,{enabled:automatic,...(normalized?{sourceConfig:normalized.config,nextFireAt:normalized.nextFireAt??null}:{})});
        }else if(automatic)throw new Error('Choose how often this workflow should run automatically');
        if(automatic&&!branch.enabled)branches.setEnabled(branch.id,true);
      })();
      // Return this committed edit, even if another editor changes settings during source refresh.
      const committed=context.outputApps.get(request.params.id);
      await sources.applyDefinitionChange(previous,branches.trigger(branch.id));await sources.refresh();notify();return committed;
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Body:{package:unknown;bindings:import('@ponderosa/core').BranchBindings;branchId?:string;memorySelection?:import('@ponderosa/core').BranchMemoryUpdateSelectionDto;fileSelections?:import('@ponderosa/core').BranchImportFileSelections;treeBindings?:Record<string,import('@ponderosa/core').BranchBindings>}}>('/api/branches/install-preview',{bodyLimit:AGENT_PACKAGE_MAX_BYTES+AGENT_PACKAGE_METADATA_MAX_BYTES+1},async(request,reply)=>{
    try{return await context.installations.preview(request.body.package,request.body.bindings,request.body.branchId,request.body.memorySelection,request.body.fileSelections,request.body.treeBindings)}catch(error){return reply.code(400).send({error:(error as Error).message,...(error instanceof BranchImportFolderError?{folderIssue:error.issue}:{})})}
  });
  app.post<{Params:{id:string}}>('/api/branches/installations/:id/role-review',async(request,reply)=>{try{return context.installations.reviewPublishedRoles(request.params.id);}catch(error){return reply.code(409).send({error:(error as Error).message});}});
  app.post<{Params:{id:string};Body?:{acknowledgeFullImport?:boolean;acknowledgeMemoryUpdate?:boolean;outputRoleReviewId?:string;acknowledgeRuntimeDataSha256?:string;acknowledgeDefinitionTreeSha256?:string}}>('/api/branches/installations/:id/confirm',async(request,reply)=>{
    try{const body=request.body??{};if(typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['acknowledgeFullImport','acknowledgeMemoryUpdate','outputRoleReviewId','acknowledgeRuntimeDataSha256','acknowledgeDefinitionTreeSha256'].includes(key))||(body.acknowledgeDefinitionTreeSha256!==undefined&&(typeof body.acknowledgeDefinitionTreeSha256!=='string'||! /^[a-f0-9]{64}$/.test(body.acknowledgeDefinitionTreeSha256)))||(body.acknowledgeRuntimeDataSha256!==undefined&&(typeof body.acknowledgeRuntimeDataSha256!=='string'||! /^[a-f0-9]{64}$/.test(body.acknowledgeRuntimeDataSha256)))||(body.outputRoleReviewId!==undefined&&typeof body.outputRoleReviewId!=='string')||(body.acknowledgeMemoryUpdate!==undefined&&typeof body.acknowledgeMemoryUpdate!=='boolean')||(body.acknowledgeFullImport!==undefined&&typeof body.acknowledgeFullImport!=='boolean'))throw new Error('Invalid installation confirmation');const result=await context.installations.confirm(request.params.id,body.acknowledgeFullImport===true,body.outputRoleReviewId,body.acknowledgeMemoryUpdate===true,body.acknowledgeRuntimeDataSha256,body.acknowledgeDefinitionTreeSha256);await sources.refresh();notify();return result}catch(error){return reply.code(409).send({error:(error as Error).message})}
  });
  app.post<{Params:{id:string};Body:{chatRef:string;agentRef:string;resolution:NonNullable<import('@ponderosa/core').ImportAgentPackageRequest['accessSettingsResolution']>}}>('/api/branches/installations/:id/access-review',async(request,reply)=>{
    try{const body=validatedObject(request.body,'Installation access review');exactObjectFields(body,['chatRef','agentRef','resolution'],'Installation access review');if(typeof body.chatRef!=='string'||typeof body.agentRef!=='string')throw new Error('Choose an installation Agent');const resolution=validatedObject(body.resolution,'Access resolution');exactObjectFields(resolution,['action','reviewSha256','agentActions'],'Access resolution');const result=await context.installations.resolveAccess(request.params.id,body.chatRef,body.agentRef,resolution as unknown as NonNullable<import('@ponderosa/core').ImportAgentPackageRequest['accessSettingsResolution']>);notify();return result;}catch(error){return reply.code(409).send({error:(error as Error).message,...context.installations.status(request.params.id)});}
  });
  app.post<{Params:{id:string};Body:{chatRef:string;agentRef:string;sharedRoot:string}}>('/api/branches/installations/:id/working-root-review',async(request,reply)=>{
    try{const body=validatedObject(request.body,'Installation working-root review');exactObjectFields(body,['chatRef','agentRef','sharedRoot'],'Installation working-root review');if(typeof body.chatRef!=='string'||typeof body.agentRef!=='string'||typeof body.sharedRoot!=='string')throw new Error('Confirm the created installation root');const result=context.installations.resolveWorkingRoot(request.params.id,body.chatRef,body.agentRef,body.sharedRoot);notify();return result;}catch(error){return reply.code(409).send({error:(error as Error).message,...context.installations.status(request.params.id)});}
  });
  app.get<{Params:{id:string};Querystring:{manifestSha256:string;sourceBranchId:string;path:string;ownerId?:string;kind?:string;key?:string}}>('/api/branches/installations/:id/runtime-import-facts',async(request,reply)=>{
    try{
      const q=request.query;
      if(typeof q.manifestSha256!=='string'||! /^[a-f0-9]{64}$/.test(q.manifestSha256)||typeof q.sourceBranchId!=='string'||typeof q.path!=='string'||q.path.length>4000)throw Error('Choose saved runtime evidence');
      const selected=q.ownerId!==undefined||q.kind!==undefined||q.key!==undefined;
      if(selected&&(typeof q.ownerId!=='string'||typeof q.kind!=='string'||typeof q.key!=='string'))throw Error('Choose one exact source fact');
      return context.installations.runtimeImportFacts(request.params.id,{manifestSha256:q.manifestSha256,sourceBranchId:q.sourceBranchId,path:JSON.parse(q.path),...(selected?{selection:{ownerId:q.ownerId!,kind:q.kind!,key:q.key!}}:{})});
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:{id:string};Querystring:{branchId:string}}>('/api/branches/installations/:id/runtime-data',async(request,reply)=>{
    try{if(typeof request.query.branchId!=='string'||!context.branches.getBranch(request.query.branchId))throw new Error('Runtime destination Branch unavailable');return context.installations.runtimeData(request.params.id,request.query.branchId)??reply.code(404).send({error:'Runtime data receipt not found'});}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:{id:string}}>('/api/branches/installations/:id',async(request,reply)=>{try{return context.installations.status(request.params.id)??reply.code(404).send({error:'Installation not found'});}catch(error){return reply.code(409).send({error:(error as Error).message});}});
  app.post<{Params:{id:string}}>('/api/branches/installations/:id/cancel',async(request,reply)=>{
    try{const result=await context.installations.cancel(request.params.id);await sources.refresh();notify();return result}catch(error){return reply.code(409).send({error:(error as Error).message})}
  });
  const packageDownloads=packageExportDownloads(app,context.dataDir,context.store.sqlite,undefined,typeof context.store.stateAdmission==='function'?()=>context.store.stateAdmission():undefined);
  const exportPackage=async(id:string,input:Record<string,unknown>,reply:import('fastify').FastifyReply)=>{
    try{
      exactObjectFields(input,['mode','includeValues','fileSelections','download'],'Branch export');
      if(input.mode!==undefined&&!['template','full'].includes(input.mode as string)||input.includeValues!==undefined&&typeof input.includeValues!=='boolean'||input.download!==undefined&&typeof input.download!=='boolean')throw Error('Choose explicit Branch export mode and values');
      const mode=input.mode==='full'?'full':'template',result=await context.installations.export(id,mode,input.includeValues===true,input.fileSelections as import('@ponderosa/core').BranchExportFileSelections|undefined,false,false,undefined,true);
      if(mode==='full')reply.header('x-ponderosa-export-warning',FULL_PACKAGE_EXPORT_WARNING);
      return await packageDownloads.send(result,'workflow-'+mode+'.ponderosa.json',reply,input.download===true,false,workingFolderOmissions(result.workingData?.package.agents ?? result.chats.flatMap(chat=>chat.agents.flatMap(agent=>agent.definition.agents))));
    }catch(error){return reply.code((error as {statusCode?:number}).statusCode??400).send({error:(error as Error).message});}
  };
  app.post<{Params:{id:string};Body:unknown}>('/api/branches/:id/package',{bodyLimit:AGENT_PACKAGE_MAX_BYTES,config:{agentPackageOperation:true},onRequest:async(_request,reply)=>{reply.raw.socket?.setTimeout?.(0);}},async(request,reply)=>{try{return await packageDownloads.prepare(request.headers['x-ponderosa-export-request'],{kind:'branch',id:request.params.id,input:request.body},reply,()=>exportPackage(request.params.id,validatedObject(request.body,'Branch export'),reply));}catch(error){return reply.code((error as {statusCode?:number}).statusCode??400).send({error:(error as Error).message,...(reply.hasHeader('x-ponderosa-export-staging')?{code:'EXPORT_STAGING_UNAVAILABLE'}:{})});}});
  app.get<{Params:{id:string};Querystring:{mode?:'template'|'full';includeValues?:string;fileSelections?:string}}>('/api/branches/:id/package',{config:{agentPackageOperation:true},onRequest:async(_request,reply)=>{reply.raw.socket?.setTimeout?.(0);}},async(request,reply)=>{
    try{return await exportPackage(request.params.id,{mode:request.query.mode,includeValues:request.query.includeValues==='true',fileSelections:request.query.fileSelections?JSON.parse(request.query.fileSelections):undefined},reply);}catch(error){return reply.code(400).send({error:(error as Error).message});}
  });

  app.post<{Body:CreateBranchRequest}>('/api/branches',async(request,reply)=>{
    try {
      if(request.body.example===undefined)return branches.create(request.body.name,request.body.idempotencyKey);
      if(request.body.example!=='approval')throw new Error('Choose an available workflow example.');
      const definition:DeployBranchRequest['definition']={
        schema:'ponderosa.branch.v1',name:'Approve a sample request',trigger:{kind:'manual'},entry:'approve',
        steps:[{id:'approve',kind:'human_gate',label:'Review sample request',prompt:'Approve this sample request to finish the workflow.',choices:['Sample request approved'],editable:false}],
        controls:[],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}},
      };
      const result=branches.unitTransaction(()=>{
        const branch=branches.create(definition.name,request.body.idempotencyKey);
        const input:DeployBranchRequest={branchId:branch.id,chatId:'',expectedVersionId:'',idempotencyKey:`sample-approval:${branch.id}`,definition,bindings:{agents:{},directories:{}}};
        return branches.deploymentReplay(input)??branches.deploy(input,new Date().toISOString(),validateLocal(input));
      }).immediate();
      notify();
      return result;
    }catch(error){return reply.code(400).send({error:(error as Error).message})}
  });
  app.post<{Params:{id:string};Body:import('@ponderosa/core').CreateProjectRequest}>('/api/branches/:id/chats',async(request,reply)=>{
    try{
      assertEditable(request.params.id);
      const key=request.headers['idempotency-key'];
      if(typeof key!=='string')return reply.code(400).send({error:'A Chat creation idempotency key is required'});
      return await context.createChat(request.body,key,{branchId:request.params.id});
    }catch(error){return reply.code((error as {statusCode?:number}).statusCode??400).send({error:error instanceof Error?error.message:'Chat creation failed'});}
  });
  app.get<{Params:{id:string};Querystring:CollectionQuery&{executionId?:string}}>('/api/branches/:id/chats',async(request,reply)=>{
    if(!branches.getBranch(request.params.id))return reply.code(404).send({error:'Branch not found'});
    try{
      const search=request.query.search?.trim()??'';
      if(search.length>200)throw new Error('Chat search must be at most 200 characters');
      const recency=context.workspace.resourceRecencySnapshot('conversation');
      const page=sqliteCollectionPage(store.sqlite,request.query,{
        baseSql:`WITH ${workspaceRecencyCte} SELECT c.id,c.title,max(c.updated_at,COALESCE(recent_use.last_used_at,'')) AS updated_at FROM conversations c LEFT JOIN recent_use ON recent_use.id=c.id WHERE c.branch_id=? AND c.branch_execution_id IS ? AND ${activeChatProductSql('c','branches')} ${search?'AND instr(lower(c.title),lower(?))>0':''}`,
        params:[recency.json,request.params.id,request.query.executionId??null,...(search?[search]:[])],order:'updated',scope:`branch-chats:${request.params.id}:${request.query.executionId??'persistent'}`,
        generationKeys:['conversations','projects'],revisionSuffix:recency.revision,
        hydrate:id=>{const chat=store.getConversation(id),owner=store.getChatContext(id);return chat&&owner?{...chat,workingDirectory:owner.hostPath,defaultEngine:owner.defaultEngine}:undefined},
      });
      applyCollectionPageHeaders(reply,page);return page.items;
    }catch(error){return sendCollectionPageError(reply,error);}
  });
  app.get<{Params:{id:string};Querystring:CollectionQuery}>('/api/branches/:id/agents',async(request,reply)=>{
    if(!branches.getBranch(request.params.id))return reply.code(404).send({error:'Branch not found'});
    try{
      const search=request.query.search?.trim()??'';
      if(search.length>200)throw new Error('Agent search must be at most 200 characters');
      const hasTeam=store.sqlite.prepare(`SELECT 1 FROM agents member WHERE member.manager_agent_id=? AND member.conversation_id=? AND ${activeAgentProductSql('member','branches')} LIMIT 1`);
      const page=sqliteCollectionPage(store.sqlite,request.query,{
        baseSql:`SELECT a.id,a.title,a.updated_at FROM agents a JOIN conversations c ON c.id=a.conversation_id
          WHERE c.branch_id=? AND c.branch_execution_id IS NULL AND ${activeAgentProductSql('a','branches')}
          ${search?"AND instr(lower(a.title),lower(?))>0":''}`,
        params:[request.params.id,...(search?[search]:[])],order:'title',scope:`branch-agents:${request.params.id}`,generationKeys:['agents','conversations','projects'],hydrate:id=>{const agent=store.getAgent(id);if(!agent)return undefined;const chat=store.getConversation(agent.conversationId),manager=agent.managerAgentId?store.getAgent(agent.managerAgentId):undefined;return {...agent,chatTitle:chat?.title??'Branch Chat',...(manager?{managerTitle:manager.title}:{}),hasTeam:Boolean(hasTeam.get(id,agent.conversationId))} satisfies import('@ponderosa/core').BranchAgentChoiceDto},
      });
      applyCollectionPageHeaders(reply,page);return page.items;
    }catch(error){return sendCollectionPageError(reply,error);}
  });
  app.get<{Params:{id:string}}>('/api/branches/:id/execution-budget',async(request,reply)=>{
    if(!branches.getBranch(request.params.id))return reply.code(404).send({error:'Branch not found'});
    try{return branches.executionBudget(request.params.id)}catch(error){return reply.code(409).send({error:(error as Error).message})}
  });
  app.get<{Params:{id:string};Querystring:{from?:string;to?:string}}>('/api/branches/:id/usage',async(request,reply)=>{
    if(!branches.getBranch(request.params.id))return reply.code(404).send({error:'Branch not found'});
    try{return store.getTokenUsage({type:'branch',id:request.params.id,productScope:'branches'},parseTokenUsageRange(request.query));}
    catch(error){return reply.code(400).send({error:error instanceof Error?error.message:'Invalid usage range'});}
  });
  const assertBudgetEditable=(id:string,commandKey:string)=>{
    // A committed receipt is a read-only replay, even while installation work fences new commands.
    if(!store.sqlite.prepare('SELECT 1 FROM branch_execution_budget_commands WHERE branch_id=? AND command_key=?').get(id,commandKey))assertEditable(id);
  };
  const budgetError=(error:unknown)=>({error:error instanceof Error?error.message:'Invalid execution budget'});
  const validateBudgetCommand=(body:unknown,allowed:string[])=>{
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!allowed.includes(key)))throw new Error('Invalid execution budget command');
  };
  app.put<{Params:{id:string};Body:import('@ponderosa/core').BranchExecutionBudgetUpdate}>('/api/branches/:id/execution-budget',async(request,reply)=>{
    if(!branches.getBranch(request.params.id))return reply.code(404).send({error:'Branch not found'});
    try{validateBudgetCommand(request.body,['commandKey','expectedRevision','expectedPeriodId','policy','acknowledgeNewPeriod']);assertBudgetEditable(request.params.id,request.body.commandKey);
      const result=branches.updateExecutionBudget(request.params.id,request.body);notify();return result;
    }catch(error){const body=budgetError(error);return reply.code(/conflict|applying|deleting/.test(body.error)?409:400).send(body)}
  });
  app.post<{Params:{id:string};Body:import('@ponderosa/core').BranchExecutionBudgetGrant}>('/api/branches/:id/execution-budget/allow',async(request,reply)=>{
    if(!branches.getBranch(request.params.id))return reply.code(404).send({error:'Branch not found'});
    try{validateBudgetCommand(request.body,['commandKey','expectedRevision','expectedPeriodId','additional']);assertBudgetEditable(request.params.id,request.body.commandKey);
      const result=branches.grantExecutions(request.params.id,request.body);notify();return result;
    }catch(error){const body=budgetError(error);return reply.code(/conflict|applying|deleting/.test(body.error)?409:400).send(body)}
  });
  app.get<{Params:{id:string}}>('/api/branches/:id/settings',async(request,reply)=>{
    if(!branches.getBranch(request.params.id))return reply.code(404).send({error:'Branch not found'});
    return publicSettings(request.params.id);
  });
  app.put<{Params:{id:string};Body:{configuration:unknown;revision:number}}>('/api/branches/:id/settings',async(request,reply)=>{
    try{assertEditable(request.params.id);const configuration=request.body.configuration as Record<string,unknown>;if(!configuration||Object.hasOwn(configuration,'secretBindings'))throw new Error('Secret bindings are managed by Engine integrations');const id=request.params.id,branch=branches.getBranch(id);if(!branch)throw new Error('Branch not found');const definition=branches.version(id,branch.versionId)!.definition;
      const candidate=validateBranchConfiguration({...configuration,secretBindings:branches.configuration(id).secretBindings},definition);
      const trigger=validateLocal({chatId:'',branchId:id,expectedVersionId:branch.versionId,idempotencyKey:'configuration-validation',definition,bindings:branches.localConfiguration(id)!},candidate);
      branches.configure(id,candidate,request.body.revision,trigger);await sources.refresh();notify();return publicSettings(id)}catch(error){return reply.code(409).send({error:(error as Error).message})}
  });
  app.put<{Params:{id:string};Body:{enabled:boolean}}>('/api/branches/:id/availability',async(request,reply)=>{
    try{branches.setEnabled(request.params.id,request.body.enabled);await sources.refresh();notify();return branches.getBranch(request.params.id)}catch(error){return reply.code(400).send({error:(error as Error).message})}
  });
  app.get<{Params:{id:string}}>('/api/branches/:id/lifecycle',async(request,reply)=>{
    const id=request.params.id,row=store.sqlite.prepare('SELECT deleting FROM branches WHERE id=?').get(id) as {deleting:number}|undefined;
    if(!row)return reply.code(404).send({error:'Branch not found'});
    return {sourceDiagnostics:context.workspace.listNotificationPage({limit:10,include:item=>Boolean(item.dedupeKey?.startsWith('branch-source:')) &&
      (item.branchId===id||item.dedupeKey?.startsWith('branch-source:poller:schedule_polling')===true)}).items.map(({id,title,body,createdAt})=>({id,title,body,createdAt})),
      deleting:Boolean(row.deleting),...(row.deleting?{deletionError:(store.sqlite.prepare('SELECT error FROM branch_retirement_errors WHERE resource_id=?').get(branchDeletionErrorResourceId(id)) as {error:string}|undefined)?.error}:{}),runCounts:readBranchRunCounts(store.sqlite,[id]).get(id)!,chats:(store.sqlite.prepare('SELECT COUNT(*) n FROM conversations WHERE branch_id=?').get(id) as {n:number}).n,
      activeExecutions:(store.sqlite.prepare("SELECT COUNT(*) n FROM branch_executions WHERE branch_id=? AND state IN ('queued','running','waiting')").get(id) as {n:number}).n,
      callers:store.sqlite.prepare('SELECT DISTINCT b.id,b.name FROM branch_dependencies d JOIN branches b ON b.id=d.branch_id WHERE d.target_branch_id=? AND d.branch_id!=?').all(id,id) as Array<{id:string;name:string}>,
      pendingRemoval:store.sqlite.prepare("SELECT r.local_id id,CASE WHEN r.agent_ref='' THEN 'Chat' ELSE 'Agent' END kind,e.error FROM branch_installation_resources r LEFT JOIN branch_retirement_errors e ON e.resource_id=r.local_id WHERE r.branch_id=? AND r.state='retiring'").all(id) as Array<{id:string;kind:'Chat'|'Agent';error?:string}>,
      updates:(store.sqlite.prepare(`SELECT id,state,error,next_attempt_at,(${BRANCH_INSTALLATION_RETRY_READY_SQL}) retry_ready,json_extract(preview_json,'$.pendingAccess') IS NOT NULL pending_access,json_extract(preview_json,'$.pendingWorkingRoot') IS NOT NULL pending_working_root,json_extract(preview_json,'$.workingDataApplication.state') working_data_state FROM branch_installation_plans WHERE branch_id=? AND state IN ('applying','canceling')`).all(id) as Array<{id:string;state:'applying'|'canceling';error:string|null;next_attempt_at:string|null;retry_ready:number;pending_access:number;pending_working_root:number;working_data_state:string|null}>).map(update=>{
        const notice=update.state!=='applying'?undefined:update.pending_access?'Review imported Agent access to continue.':update.pending_working_root?'Choose a working folder to continue.':update.working_data_state==='incomplete'?'Inspect the incomplete working-folder restoration.':undefined;
        return {id:update.id,state:update.state,...(update.error?{error:update.error}:{}),...(notice?{notice}:{}),
          retry:update.state!=='applying'?'none' as const:update.next_attempt_at===BRANCH_INSTALLATION_HOLD_UNTIL||notice?'held' as const:update.error&&update.next_attempt_at&&update.retry_ready?'scheduled' as const:'none' as const};
      })} satisfies import('@ponderosa/core').BranchLifecycleDto;
  });
  app.get<{Params:{id:string}}>('/api/branches/:id/dependencies',async request=>({
    calls:store.sqlite.prepare('SELECT target_branch_id id,ref FROM branch_dependencies WHERE branch_id=?').all(request.params.id),
    callers:store.sqlite.prepare('SELECT branch_id id,ref FROM branch_dependencies WHERE target_branch_id=?').all(request.params.id),
  }));
  app.get<{ Querystring: { chatId?: string;cursor?:string;before?:string;search?:string;section?:string } }>('/api/branches', async(request,reply)=>{
    if(Object.values(request.query).some(value=>typeof value!=='string'))return reply.code(400).send({error:'Workflow query values must be strings'});
    if(request.query.before!==undefined)return reply.code(400).send({error:'Workflow pagination changed. Reload the application.'});
    if(request.query.section!==undefined&&request.query.section!=='organized')return reply.code(400).send({error:'Invalid workflow section'});
    const preferences=context.preferences?.(),organized=request.query.section==='organized';
    const ids=organized?[...new Set([
      ...(preferences?.starredResourceIds??[]).filter(id=>id.startsWith('branch:')).map(id=>id.slice(7)),
      ...(preferences?.branchFolders??[]).flatMap(folder=>folder.branchIds),
    ])].sort():undefined;
    const sort=preferences?.branchSort??'last_used',search=(request.query.search??'').trim().slice(0,240);
    const recency=context.workspace.resourceRecencySnapshot('branch');
    const scope=createHash('sha256').update(stableJson({product:'branches',chatId:request.query.chatId??'',search,ids,sort,order:preferences?.branchOrder??[]})).digest('base64url');
    const collection=branches.branchDirectoryRevision(request.query.chatId,search,ids);
    const revision=sqliteCollectionGeneration(store.sqlite,[])+':'+collection.revision+(sort==='last_used'?':'+recency.revision:'');
    try {
      let before:string|undefined;
      if(request.query.cursor){
        if(organized||request.query.cursor.length>2048)throw new Error('Invalid workflow cursor');
        const cursor=JSON.parse(Buffer.from(request.query.cursor,'base64url').toString('utf8'));
        if(cursor?.v!==1||cursor.scope!==scope||typeof cursor.revision!=='string'||typeof cursor.before!=='string'||!cursor.before||cursor.before.length>200)throw new Error('Invalid workflow cursor');
        if(cursor.revision!==revision)throw new StaleCollectionCursorError();
        before=cursor.before;
      }
      const rows=branches.listBranches(request.query.chatId,before,search,{ids,sort,order:preferences?.branchOrder,recency:recency.json,completeOrganized:organized,limit:101});
      const hasMore=!organized&&rows.length>100,items=organized?rows:rows.slice(0,100);
      applyCollectionPageHeaders(reply,{items,total:collection.total,limit:organized?items.length:100,hasMore,...(hasMore?{cursor:Buffer.from(JSON.stringify({v:1,scope,revision,before:items.at(-1)!.id})).toString('base64url')}:{})});
      return items;
    } catch(error){return sendCollectionPageError(reply,error,'Invalid workflow cursor');}
  });
  app.get<{Querystring:{activeCursor?:string;outcomeCursor?:string;attentionCursor?:string}}>('/api/branches/home',async(request,reply)=>{
    const decode=(value:string|undefined,section:string):{at:string;id:string}|undefined=>{
      if(value===undefined)return undefined;
      if(!value||value.length>512)throw new Error('Invalid Home cursor');
      const cursor=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
      if(!cursor||cursor.version!==1||cursor.product!=='branches'||cursor.section!==section||typeof cursor.at!=='string'||!cursor.at||cursor.at.length>64||typeof cursor.id!=='string'||!cursor.id||cursor.id.length>200)throw new Error('Invalid Home cursor');
      return {at:cursor.at,id:cursor.id};
    };
    const encode=(section:string,next:{at:string;id:string}|undefined)=>next?Buffer.from(JSON.stringify({version:1,product:'branches',section,...next})).toString('base64url'):undefined;
    let activeBefore,outcomeBefore,attentionBefore;
    try{activeBefore=decode(request.query.activeCursor,'active');outcomeBefore=decode(request.query.outcomeCursor,'outcomes');attentionBefore=decode(request.query.attentionCursor,'attention');}
    catch{return reply.code(400).send({error:'Invalid Home cursor'});}
    const executions=branches.homeExecutions({activeBefore,outcomeBefore});
    const attention=workspaceNotificationPage(context,'branches',{limit:6,kind:'attention',...(attentionBefore?{before:{createdAt:attentionBefore.at,id:attentionBefore.id}}:{})});
    const providers=new Map<string,Promise<ProviderIntakeStatus|undefined>>();
    const providerStatus=(id:string)=>{
      if(!providers.has(id))providers.set(id,Promise.resolve().then(()=>context.providerStatus?.(id)));
      return providers.get(id)!;
    };
    const project=async(items:typeof executions.activeExecutions.items)=>Promise.all(items.map(async({budgetWait,...item})=>{
      const summary=await branchOperationalSummary(store.sqlite,{id:item.id,state:item.state,...(budgetWait?{budgetWait}:{})},providerStatus,false,undefined,undefined,context.deploymentAdmission);
      return {...item,operational:{state:summary.state,label:summary.label}};
    }));
    const branchIds=[...new Set(attention.items.flatMap(item=>item.branchId?[item.branchId]:[]))];
    const names=store.sqlite.prepare('SELECT id,name FROM branches WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(branchIds)) as Array<{id:string;name:string}>;
    return {observedAt:new Date().toISOString(),workflowCount:executions.workflowCount,activeExecutionCount:executions.activeExecutionCount,openActionCount:attention.openActionCount,
      activeExecutions:{items:await project(executions.activeExecutions.items),nextCursor:encode('active',executions.activeExecutions.next)},
      recentOutcomes:{items:await project(executions.recentOutcomes.items),nextCursor:encode('outcomes',executions.recentOutcomes.next)},
      attention:{items:attention.items,nextCursor:encode('attention',attention.nextCursor?{at:attention.nextCursor.createdAt,id:attention.nextCursor.id}:undefined)},
      branchNames:Object.fromEntries(names.map(row=>[row.id,row.name])),
    } satisfies BranchHomeDto;
  });
  app.get<{Params:{id:string}}>('/api/branches/diagnostics/:id', (request,reply)=>{
    reply.header('cache-control','private, no-store');
    return resolveBranchDiagnostic(context,request.params.id);
  });
  app.get<{Params:{id:string}}>('/api/branches/attention/:id', async (request,reply)=>{
    reply.header('cache-control','no-store');
    const notice=context.workspace.getNotification(request.params.id);
    if(!notice)return {state:'unavailable'} as const;
    const destination = resolveBranchAttention(context,notice);
    if (destination.target?.kind === "chat" && destination.target.focusMessageId?.startsWith("decision:")) {
      const decision = context.workspace.getDecision(destination.target.focusMessageId.slice(9));
      if (decision) await context.refreshAppApproval?.(decision);
      return resolveBranchAttention(context, context.workspace.getNotification(notice.id) ?? notice);
    }
    return destination;
  });
  app.get<{Querystring:{search?:string}}>('/api/branches/contexts',async request=>{
    const search=(request.query.search??'').trim().slice(0,200);
    const rows=store.sqlite.prepare(`SELECT c.id FROM conversations c WHERE ${activeChatProductSql('c','branches')} AND c.branch_execution_id IS NULL AND (?='' OR instr(lower(c.title),lower(?))>0) ORDER BY c.updated_at DESC LIMIT 100`).all(search,search) as Array<{id:string}>;
    return rows.flatMap(({id})=>{const chat=store.getConversation(id),context=store.getChatContext(id);return chat&&context?[{...chat,workingDirectory:context.hostPath,defaultEngine:context.defaultEngine}]:[]});
  });
  app.get<{Params:{id:string}}>('/api/branches/contexts/:id',async(request,reply)=>{
    const owner=activeChatResourceOwner(store,'chat',request.params.id);
    const chat=owner?.branchId?store.getConversation(request.params.id):undefined,binding=chat?store.getChatContext(request.params.id):undefined;
    return chat?.branchId&&binding?{...chat,workingDirectory:binding.hostPath,defaultEngine:binding.defaultEngine}:reply.code(404).send({error:'Chat not found'});
  });
  app.get<{Params:{id:string}}>('/api/branches/:id',async(request,reply)=>branches.getBranch(request.params.id)??reply.code(404).send({error:'Branch not found'}));
  app.get<{Params:{id:string}}>('/api/branches/:id/trigger',async(request,reply)=>branches.trigger(request.params.id)??reply.code(404).send({error:'Trigger not found'}));
  app.get<{Params:{id:string};Querystring:{limit?:string;before?:string}}>('/api/branches/:id/trigger/occurrences',async(request,reply)=>{
    if(!branches.getBranch(request.params.id))return reply.code(404).send({error:'Branch not found'});
    const limit=Number(request.query.limit??50);
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)return reply.code(400).send({error:'limit must be between 1 and 100'});
    const before=request.query.before;
    const boundary=before&&before.length<=200?store.sqlite.prepare('SELECT occurrence.created_at FROM trigger_occurrences occurrence JOIN trigger_definitions owner ON owner.id=occurrence.trigger_id WHERE occurrence.id=? AND owner.branch_id=?').get(before,request.params.id) as {created_at:string}|undefined:undefined;
    if(before&&!boundary)return reply.code(400).send({error:'Invalid trigger occurrence cursor'});
    const rows=store.sqlite.prepare(`SELECT occurrence.id FROM trigger_occurrences occurrence JOIN trigger_definitions owner ON owner.id=occurrence.trigger_id WHERE owner.branch_id=? ${boundary?'AND (occurrence.created_at<? OR (occurrence.created_at=? AND occurrence.id<?))':''} ORDER BY occurrence.created_at DESC,occurrence.id DESC LIMIT ?`).all(request.params.id,...(boundary?[boundary.created_at,boundary.created_at,before]:[]),limit) as Array<{id:string}>;
    return rows.map(row=>branches.triggers.getTriggerOccurrence(row.id)!);
  });
  app.patch<{Params:{id:string};Body:unknown}>('/api/branches/:id/trigger',async(request,reply)=>{
    try{
      const body=validatedObject(request.body,'Branch trigger');exactObjectFields(body,['enabled','reviewedTrigger'],'Branch trigger');
      if(typeof body.enabled!=='boolean'||!body.reviewedTrigger)throw new Error('An enabled switch and reviewed trigger snapshot are required');
      assertEditable(request.params.id);
      const current=branches.trigger(request.params.id);if(!current)return reply.code(404).send({error:'Trigger not found'});
      const reviewed=validatedObject(body.reviewedTrigger,'Reviewed Branch trigger');
      const config=current.sourceConfig;
      // A short interval can fire between review and Pause. Its clock cursor is telemetry.
      const comparable=(trigger:Record<string,unknown>)=>{
        const {nextFireAt,lastFiredAt,updatedAt,...definition}=trigger;
        return definition;
      };
      const shortInterval='scheduleKind'in config&&config.scheduleKind==='interval'&&config.everyMs<60_000;
      if(stableJson(shortInterval?comparable({...current}):current)!==stableJson(shortInterval?comparable(reviewed):reviewed))
        return reply.code(409).send({error:'Branch trigger changed; refresh before editing intake'});
      const normalized=body.enabled&&!current.enabled?normalizeTriggerSourceConfig(current.sourceKind,current.sourceConfig):undefined;
      const trigger=branches.triggers.updateTriggerDefinition(current.id,{enabled:body.enabled,...(normalized?{sourceConfig:normalized.config,nextFireAt:normalized.nextFireAt??null}:{})});
      await sources.applyDefinitionChange(current,trigger);await sources.refresh();notify();return trigger;
    }catch(error){return reply.code(400).send({error:error instanceof Error?error.message:'Invalid Branch trigger switch'});}
  });
  // Webhooks share the ordinary Origin and request admission checks.
  app.post<{Params:{id:string};Body:unknown}>('/api/trigger-webhooks/:id',{bodyLimit:1024*1024},async(request,reply)=>{
    if(!request.headers['content-type']?.split(';')[0]?.trim().match(/^application\/json$/i))return reply.code(415).send({error:'Branch webhooks require application/json'});
    const eventId=request.headers['x-ponderosa-event-id'];
    try{
      const result=sources.verifyAndRecordWebhook({triggerId:request.params.id,eventId:typeof eventId==='string'?eventId:'',payload:request.body,remoteAddress:request.ip});
      return reply.code(result.replayed?200:202).send(result);
    }catch(error){const message=error instanceof Error?error.message:'Webhook rejected';return reply.code(message.includes('idempotency conflict')?409:message.includes('unavailable')?503:message.includes('not found')?404:400).send({error:message});}
  });
  app.post<{ Body: DeployBranchRequest }>('/api/branches/preview', async (request, reply) => {
    try {
      const input=request.body,projected=validateLocal(input),preview=branches.preview(input);
      const live=branches.trigger(input.branchId!);
      const before=live?{sourceKind:live.sourceKind,sourceConfig:live.sourceConfig,enabled:live.enabled}:null;
      const source=input.definition.trigger;
      const after=source.kind!=='manual'&&projected?{sourceKind:source.kind,sourceConfig:projected.sourceConfig,enabled:projected.enabledOverride??input.bindings.triggers![source.configRef]!.enabled}:null;
      if(stableJson(before)!==stableJson(after))return {...preview,triggerChange:{before,after}};
      if(after?.sourceKind==='schedule'&&'scheduleKind' in after.sourceConfig&&after.sourceConfig.scheduleKind!=='once'){
        return {...preview,unchangedScheduleEnabled:after.enabled};
      }
      return preview;
    }catch(error){return reply.code(400).send({error:error instanceof Error?error.message:'Invalid deployment preview',...(error instanceof BranchValidationError?{issues:[error.issue]}:{})})}
  });
  app.post<{Body:unknown}>('/api/branches/import-preview',{
    bodyLimit:AGENT_PACKAGE_MAX_BYTES+AGENT_PACKAGE_METADATA_MAX_BYTES+1,
    // Fastify parses JSON before the handler. Use a fixed diagnostic rather
    // than echoing parser text, which may include private file contents.
    errorHandler(error,_request,reply){
      if(error.code==='FST_ERR_CTP_EMPTY_JSON_BODY')return reply.code(400).send({error:'The workflow file is empty. Choose a JSON workflow package.'});
      if(error.code==='FST_ERR_CTP_INVALID_JSON_BODY')return reply.code(400).send({error:'Could not parse the workflow JSON. Check for missing or extra quotes, commas, brackets, or unsupported object keys.'});
      throw error;
    },
  },async(request,reply)=>{
    try{return request.body&&typeof request.body==='object'&&'schema'in request.body&&request.body.schema==='ponderosa.branch-installation.v1'?context.installations.validate(request.body):importBranchPackage(request.body)}catch(error){return reply.code(400).send({error:error instanceof Error?error.message:'Invalid package'})}
  });
  app.get<{Params:{id:string};Querystring:{revisionId?:string}}>('/api/branches/:id/configuration',async(request,reply)=>{
    const bindings=request.query.revisionId?branches.bindingRevision(request.params.id,request.query.revisionId):branches.localConfiguration(request.params.id);
    return bindings??reply.code(404).send({error:'Branch configuration not found'});
  });
  app.get<{Params:{id:string};Querystring:{before?:string}}>('/api/branches/:id/versions',async(request,reply)=>{
    try{return branches.versions(request.params.id,request.query.before)}catch(error){return reply.code(400).send({error:error instanceof Error?error.message:'Invalid cursor'})}
  });
  app.get<{Params:{id:string}}>('/api/branches/:id/export',async(request,reply)=>{
    const branch=branches.getBranch(request.params.id);if(!branch)return reply.code(404).send({error:'Branch not found'});
    return reply.header('content-disposition','attachment; filename="workflow.ponderosa.json"').send(exportBranchPackage(branches.version(branch.id,branch.versionId)!.definition));
  });
  app.post<{ Body: DeployBranchRequest }>('/api/branches/deploy', async (request, reply) => {
    try {
      const input = request.body;
      assertEditable(input.branchId!);
      const replay = branches.deploymentReplay(input);
      if (replay) { await sources.reconcileBranch(replay.id); return replay; }
      const trigger=validateLocal(input);
      const currentTrigger=input.branchId?branches.trigger(input.branchId):undefined;
      const result = branches.deploy(input, new Date().toISOString(), trigger);
      await sources.applyDefinitionChange(currentTrigger,branches.trigger(result.id));
      notify();
      return result;
    } catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : 'Invalid Branch deployment', ...(error instanceof BranchValidationError?{issues:[error.issue]}:{}) }); }
  });
  app.post<{ Params: { id: string }; Body: { occurrenceKey: string; input: string; expectedVersionId?: string } }>('/api/branches/:id/executions', async (request, reply) => {
    try { const execution = branches.accept(request.params.id, request.body.occurrenceKey, request.body.input, undefined, request.body.expectedVersionId); notify(); return execution; }
    catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : 'Invalid Branch input' }); }
  });
  app.post<{Params:{id:string;executionId:string}}>('/api/branches/:id/executions/:executionId/initial-checkpoint',async(request,reply)=>{
    try{
      const body=validatedObject(request.body??{},'Initial checkpoint');exactObjectFields(body,[],'Initial checkpoint');
      return branches.saveInitialCheckpoint(request.params.id,request.params.executionId);
    }catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Initial checkpoint capture failed'});}
  });
  app.get<{Params:{id:string;executionId:string}}>('/api/branches/:id/executions/:executionId/initial-checkpoint',async(request,reply)=>{
    try{return branches.initialCheckpoint(request.params.id,request.params.executionId)??reply.code(404).send({error:'Initial checkpoint not found'});}
    catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Invalid initial checkpoint'});}
  });
  app.post<{Params:{id:string;executionId:string};Body:{checkpointId:number;expectedHash:string;commandKey:string}}>('/api/branches/:id/executions/:executionId/rewind-initial',async(request,reply)=>{
    try{
      const body=validatedObject(request.body,'Initial rewind');exactObjectFields(body,['checkpointId','expectedHash','commandKey'],'Initial rewind');
      if(typeof body.checkpointId!=='number'||typeof body.expectedHash!=='string'||typeof body.commandKey!=='string')throw new Error('Invalid initial rewind command');
      const result=branches.rewindInitial(request.params.id,request.params.executionId,body.checkpointId,body.expectedHash,body.commandKey);notify();return result;
    }catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Initial rewind failed'});}
  });
  app.post<{Params:{id:string;executionId:string};Body:unknown}>('/api/branches/:id/executions/:executionId/checkpoint-interruption',async(request,reply)=>{
    try{
      const body=validatedObject(request.body,'Checkpoint interruption');exactObjectFields(body,['action','expectedId','commandKey'],'Checkpoint interruption');
      if(!['interrupt','resume'].includes(String(body.action))||typeof body.expectedId!=='string'||typeof body.commandKey!=='string')throw Error('Invalid checkpoint interruption command');
      const result=branches.checkpointInterruption(request.params.id,request.params.executionId,body.action as 'interrupt'|'resume',body.expectedId,body.commandKey);notify();return result;
    }catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Checkpoint interruption failed'});}
  });
  app.get<{Params:{id:string;executionId:string};Querystring:{before?:string}}>('/api/branches/:id/executions/:executionId/historical-checkpoints',async(request,reply)=>{
    try{return branches.historicalCheckpoints(request.params.id,request.params.executionId,request.query.before===undefined?undefined:Number(request.query.before));}
    catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Historical checkpoints unavailable'});}
  });
  app.post<{Params:{id:string;executionId:string};Body:unknown}>('/api/branches/:id/executions/:executionId/host-graph-review',async(request,reply)=>{
    try{
      const body=validatedObject(request.body,'Host graph review');exactObjectFields(body,['checkpointId','expectedHash'],'Host graph review');
      if(typeof body.checkpointId!=='number'||typeof body.expectedHash!=='string')throw Error('Invalid host graph selection');
      return branches.reviewHostGraph(request.params.id,request.params.executionId,{checkpointId:body.checkpointId,expectedHash:body.expectedHash},hostArtifactGrant);
    }catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Host graph review unavailable'});}
  });
  app.post<{Params:{id:string;executionId:string};Body:unknown}>('/api/branches/:id/executions/:executionId/restore-host-graph',async(request,reply)=>{
    try{
      const body=validatedObject(request.body,'Host graph restore');exactObjectFields(body,['checkpointId','expectedHash','reviewHash','commandKey','reconcileEffects'],'Host graph restore');
      if(typeof body.checkpointId!=='number'||typeof body.expectedHash!=='string'||typeof body.reviewHash!=='string'||typeof body.commandKey!=='string'||body.reconcileEffects!==true)throw Error('Invalid reviewed graph reconciliation');
      const result=branches.restoreHostGraph(request.params.id,request.params.executionId,body as unknown as import('@ponderosa/core').BranchHostGraphRestoreInput,hostArtifactGrant);notify();return result;
    }catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Host graph restoration refused'});}
  });
  app.post<{Params:{id:string;executionId:string};Body:unknown}>('/api/branches/:id/executions/:executionId/host-request-review',async(request,reply)=>{
    try{
      const body=validatedObject(request.body,'Host Request review');exactObjectFields(body,['checkpointId','expectedHash','requestId'],'Host Request review');
      if(typeof body.checkpointId!=='number'||typeof body.expectedHash!=='string'||typeof body.requestId!=='string')throw Error('Invalid host Request selection');
      return branches.reviewHostRequest(request.params.id,request.params.executionId,{checkpointId:body.checkpointId,expectedHash:body.expectedHash,requestId:body.requestId},hostArtifactGrant);
    }catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Host Request review unavailable'});}
  });
  app.post<{Params:{id:string;executionId:string};Body:unknown}>('/api/branches/:id/executions/:executionId/adopt-host-request',async(request,reply)=>{
    try{
      const body=validatedObject(request.body,'Host Request adoption');exactObjectFields(body,['checkpointId','expectedHash','requestId','reviewHash','commandKey','instruction','mode','acknowledgeChangedBindings','acknowledgeSecretBindings'],'Host Request adoption');
      if(typeof body.checkpointId!=='number'||typeof body.expectedHash!=='string'||typeof body.requestId!=='string'||typeof body.reviewHash!=='string'||typeof body.commandKey!=='string'||typeof body.instruction!=='string'||!['reconcile','independent'].includes(String(body.mode)))throw Error('Invalid host Request adoption');
      for(const key of ['acknowledgeChangedBindings','acknowledgeSecretBindings'])if(body[key]!==undefined&&typeof body[key]!=='boolean')throw Error('Invalid authority acknowledgement');
      const result=branches.adoptHostRequest(request.params.id,request.params.executionId,body as unknown as import('@ponderosa/core').BranchHostRequestAdoption,hostArtifactGrant);notify();return result;
    }catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Host Request adoption refused'});}
  });
  const ownedResource=(branchId:string,executionId:string,stepId:string)=>{
    if(!store.sqlite.prepare('SELECT 1 FROM branch_resources r JOIN branch_executions e ON e.id=r.execution_id WHERE r.step_execution_id=? AND e.id=? AND e.branch_id=?').get(stepId,executionId,branchId))throw Error('Resource owner unavailable');
  };
  app.get<{Params:{id:string;executionId:string;stepId:string}}>('/api/branches/:id/executions/:executionId/resources/:stepId/generation-history-captures',(request,reply)=>{
    try{const p=request.params;ownedResource(p.id,p.executionId,p.stepId);return context.resources.listGenerationHistoryCaptures(p.executionId,p.stepId);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:{id:string;executionId:string;stepId:string}}>('/api/branches/:id/executions/:executionId/resources/:stepId/generation-history-preview',(request,reply)=>{
    try{const p=request.params;ownedResource(p.id,p.executionId,p.stepId);return branches.previewGenerationHistoryCapture(p.executionId);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:{id:string;executionId:string;stepId:string}}>('/api/branches/:id/executions/:executionId/resources/:stepId/generation-one-captures',(request,reply)=>{
    try{const p=request.params;ownedResource(p.id,p.executionId,p.stepId);return context.resources.listGenerationOneCaptures(p.executionId,p.stepId);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:{id:string;executionId:string;stepId:string}}>('/api/branches/:id/executions/:executionId/resources/:stepId/generation-one-preview',(request,reply)=>{
    try{const p=request.params;ownedResource(p.id,p.executionId,p.stepId);return branches.previewGenerationOneCapture(p.executionId);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:{id:string;executionId:string;stepId:string};Querystring:{commandKey:string}}>('/api/branches/:id/executions/:executionId/resources/:stepId/issued-checkpoint',async(request,reply)=>{
    try{const p=request.params;ownedResource(p.id,p.executionId,p.stepId);if(typeof request.query.commandKey!=='string'||!request.query.commandKey.trim()||request.query.commandKey.length>200)throw Error('Capture command key required');return context.resources.issuedResourceCaptureStatus(p.executionId,p.stepId,request.query.commandKey);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Params:{id:string;executionId:string;stepId:string};Body:import('@ponderosa/core').BranchIssuedResourceCaptureInput}>('/api/branches/:id/executions/:executionId/resources/:stepId/issued-checkpoint',async(request,reply)=>{
    try{const p=request.params;ownedResource(p.id,p.executionId,p.stepId);const body=validatedObject(request.body,'Issued capture');exactObjectFields(body,['commandKey','expectedGeneration','expectedReviewHash'],'Issued capture');
      if(typeof body.commandKey!=='string'||typeof body.expectedGeneration!=='number')throw Error('Exact issued capture identity required');
      return await context.resources.captureIssuedResource(p.executionId,p.stepId,body.expectedGeneration,body.commandKey,body.expectedReviewHash as string|undefined);
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:{id:string;executionId:string;stepId:string}}>('/api/branches/:id/executions/:executionId/resources/:stepId',async(request,reply)=>{
    try{const p=request.params;ownedResource(p.id,p.executionId,p.stepId);return await context.resources.inspectResource(p.stepId);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:{id:string;executionId:string;stepId:string};Querystring:{commandKey:string}}>('/api/branches/:id/executions/:executionId/resources/:stepId/checkpoint-custody',async(request,reply)=>{
    try{const p=request.params;ownedResource(p.id,p.executionId,p.stepId);return branches.resourceCustodyReleaseStatus(p.stepId,request.query.commandKey);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:{id:string;executionId:string;stepId:string}}>('/api/branches/:id/executions/:executionId/resources/:stepId/copy-history',async(request,reply)=>{
    try{const p=request.params;ownedResource(p.id,p.executionId,p.stepId);return await context.resources.temporaryCopyHistory(p.stepId);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:{id:string;executionId:string;stepId:string}}>('/api/branches/:id/executions/:executionId/resources/:stepId/access-review',async(request,reply)=>{
    try{const p=request.params;ownedResource(p.id,p.executionId,p.stepId);return await context.resources.reviewRestoreAccess(p.stepId);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Params:{id:string;executionId:string;stepId:string};Body:unknown}>('/api/branches/:id/executions/:executionId/resources/:stepId/access-review',async(request,reply)=>{
    try{
      const p=request.params;ownedResource(p.id,p.executionId,p.stepId);
      if(!request.body||typeof request.body!=='object'||Array.isArray(request.body))throw Error('Explicit current destination access choice required');
      const body=request.body as Record<string,unknown>,wrapped=Object.hasOwn(body,'accessSettingsResolution');
      const selection=(wrapped?body.accessSettingsResolution:body) as NonNullable<import('@ponderosa/core').ImportAgentPackageRequest['accessSettingsResolution']>;
      if(!selection||typeof selection.reviewSha256!=='string'||!['keep_destination','use_source'].includes(selection.action))throw Error('Explicit current destination access choice required');
      let consent:{snapshotSha256:string;copySourceMemory:boolean;allowFindingsWriteback:boolean}|undefined;
      if(wrapped){
        if(typeof body.snapshotSha256!=='string'||typeof body.copySourceMemory!=='boolean'||typeof body.allowFindingsWriteback!=='boolean')throw Error('Explicit expert copy memory choices required');
        consent={snapshotSha256:body.snapshotSha256,copySourceMemory:body.copySourceMemory,allowFindingsWriteback:body.allowFindingsWriteback};
      }
      const result=await context.resources.reviewRestoreAccess(p.stepId,selection,consent,{actor:{kind:'user',id:'local-operator'},origin:'operator_api',requestId:request.id});notify();return result;
    }catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.delete<{Params:{id:string;executionId:string;stepId:string};Body:import('@ponderosa/core').BranchResourceCustodyReleaseInput}>('/api/branches/:id/executions/:executionId/resources/:stepId/checkpoint-custody',async(request,reply)=>{
    try{const p=request.params;ownedResource(p.id,p.executionId,p.stepId);const body=validatedObject(request.body,'Resource custody release');exactObjectFields(body,['commandKey','expectedGeneration','expectedCustodyId','expectedReceiptSha256'],'Resource custody release');return await context.resources.releaseCapture(p.stepId,body as unknown as import('@ponderosa/core').BranchResourceCustodyReleaseInput);}catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  const foreignPath='/api/branches/:id/executions/:executionId/foreign-continuation';
  app.get<{Params:{id:string;executionId:string};Querystring:{planId:string}}>(foreignPath+'/source',(request,reply)=>{
    try{const planId=request.query.planId;if(typeof planId!=='string'||!planId||planId.length>200)throw Error('Original installation required');const saved=branches.foreignContinuationSource(request.params.id,planId);if(!saved||!Object.values(saved.receipt.executionMap).includes(request.params.executionId))throw Error('Original held owner unavailable');return saved;}
    catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Params:{id:string;executionId:string};Body:import('@ponderosa/core').BranchForeignContinuationSelection}>(foreignPath+'/review',(request,reply)=>{
    try{const body=validatedObject(request.body,'Foreign checkpoint selection');exactObjectFields(body,['planId','sourceExecutionId','checkpointKey','checkpointSha256'],'Foreign checkpoint selection');const review=branches.reviewForeignContinuation(request.params.id,body as unknown as import('@ponderosa/core').BranchForeignContinuationSelection);if(review.importedExecutionId!==request.params.executionId)throw Error('Imported owner selection differs');return review;}
    catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Params:{id:string;executionId:string};Body:import('@ponderosa/core').BranchForeignContinuationInput}>(foreignPath,(request,reply)=>{
    try{const body=validatedObject(request.body,'Fresh foreign continuation');exactObjectFields(body,['planId','sourceExecutionId','checkpointKey','checkpointSha256','commandKey','reviewSha256','acceptCurrentAuthority'],'Fresh foreign continuation');const result=branches.continueForeignCheckpoint(request.params.id,request.params.executionId,body as unknown as import('@ponderosa/core').BranchForeignContinuationInput);notify();return result;}
    catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.get<{Params:{id:string;executionId:string};Querystring:{commandKey:string}}>(foreignPath,(request,reply)=>{
    try{if(typeof request.query.commandKey!=='string')throw Error('Original command key required');return branches.foreignContinuationReceipt(request.params.id,request.params.executionId,request.query.commandKey)??reply.code(404).send({error:'Foreign continuation command not found'});}
    catch(error){return reply.code(409).send({error:(error as Error).message});}
  });
  app.post<{Params:{id:string;executionId:string};Body:import('@ponderosa/core').BranchHistoricalRewindInput}>('/api/branches/:id/executions/:executionId/rewind-historical',async(request,reply)=>{
    try{
      const body=validatedObject(request.body,'Historical rewind');exactObjectFields(body,['checkpointId','expectedHash','commandKey','graphReview'],'Historical rewind');
      if(typeof body.checkpointId!=='number'||typeof body.expectedHash!=='string'||typeof body.commandKey!=='string')throw Error('Invalid historical rewind command');
      let graph: {reviewHash:string;reconcileEffects:true;grant:typeof hostArtifactGrant}|undefined;
      if(body.graphReview!==undefined){
        const review=validatedObject(body.graphReview,'Historical graph review');exactObjectFields(review,['reviewHash','reconcileEffects'],'Historical graph review');
        if(typeof review.reviewHash!=='string'||review.reconcileEffects!==true)throw Error('Invalid historical graph review');
        graph={reviewHash:review.reviewHash,reconcileEffects:true,grant:hostArtifactGrant};
      }
      await context.resources.verifyHistoricalCustody(request.params.executionId,body.checkpointId,body.expectedHash);
      const result=branches.rewindHistorical(request.params.id,request.params.executionId,body.checkpointId,body.expectedHash,body.commandKey,undefined,graph);notify();return result;
    }catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Historical rewind failed'});}
  });
  app.post<{ Params: { id: string }; Body: BranchGateResolution }>('/api/branch-gates/:id/resolve', async (request, reply) => {
    try { const result = branches.resolveGate(request.params.id, request.body); notify(); return result; }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : 'Gate resolution failed' }); }
  });
  app.post<{ Params: { id: string }; Body: BranchIntervention }>('/api/branch-executions/:id/intervene', async (request, reply) => {
    try { const result = branches.intervene(request.params.id, request.body); notify(); return result; }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : 'Intervention failed' }); }
  });
  const savedResultPath='/api/branch-executions/:id/steps/:stepExecutionId/saved-result';
  app.get<{Params:{id:string;stepExecutionId:string}}>(savedResultPath,(request)=>{
    const {id,stepExecutionId}=request.params;
    const saved=branches.savedResultCandidate(id,stepExecutionId);
    if(!saved)return {available:false};
    const {sourceRunId,text,outputHash}=saved;
    return {available:true,sourceRunId,text,outputHash};
  });
  app.post<{Params:{id:string;stepExecutionId:string};Body:unknown}>(savedResultPath,(request,reply)=>{
    try{
      const input=validatedObject(request.body,'Saved result review');
      exactObjectFields(input,['commandKey','expectedRevision','sourceRunId','outputHash','disposition'],'Saved result review');
      const {commandKey,expectedRevision,sourceRunId,outputHash,disposition}=input;
      if(typeof commandKey!=='string'||typeof expectedRevision!=='number'||!Number.isSafeInteger(expectedRevision)||
        typeof sourceRunId!=='string'||typeof outputHash!=='string'||!/^[0-9a-f]{64}$/.test(outputHash)||
        (disposition!=='completed'&&disposition!=='blocked'))throw Error('Invalid saved result review');
      const result=branches.recoverSavedResult(request.params.id,request.params.stepExecutionId,
        {commandKey,expectedRevision,sourceRunId,outputHash,disposition});
      notify();
      return result;
    }catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Could not record the saved result'});}
  });
  app.post<{Params:{id:string;stepExecutionId:string};Body:unknown}>('/api/branch-executions/:id/steps/:stepExecutionId/retry-context', (request,reply)=>{
    try{
      const input=validatedObject(request.body,'Step recovery');
      exactObjectFields(input,['requestId','activationId','expectedRevision','commandKey','expectedHold'],'Step recovery');
      const {requestId,activationId,expectedRevision,commandKey,expectedHold}=input;
      if(typeof requestId!=='string'||typeof activationId!=='string'||!Number.isSafeInteger(expectedRevision)
        ||typeof commandKey!=='string'||!commandKey.trim()||commandKey.length>200
        ||expectedHold!==undefined&&(typeof expectedHold!=='string'||!expectedHold||expectedHold.length>200))throw Error('Invalid step recovery');
      const result=store.sqlite.transaction(()=>{
        const target=store.sqlite.prepare(`SELECT r.project_id,
          e.revision=? AND e.cancel_requested=0 AND e.state IN ('queued','running','waiting')
            AND s.state='waiting' AND a.state='waiting' AND a.cancel_requested=0 AND p.step_execution_id=s.id
            AND NOT EXISTS (SELECT 1 FROM branch_attempts newer WHERE newer.step_execution_id=s.id AND newer.number>a.number) AS eligible
          FROM branch_step_executions s
          JOIN branch_executions e ON e.id=s.execution_id
          JOIN branch_attempts a ON a.step_execution_id=s.id
          JOIN branch_paths p ON p.id=s.path_id
          JOIN coordination_requests r ON r.id=a.request_id
          WHERE s.id=? AND e.id=? AND r.id=?
            AND NOT EXISTS(SELECT 1 FROM branch_commands cmd WHERE cmd.execution_id=e.id AND cmd.command_key='portable-runtime-data')`)
          .get(expectedRevision,request.params.stepExecutionId,request.params.id,requestId) as {project_id:string;eligible:number}|undefined;
        if(!target)throw Error('This step changed. Refresh the run to see the current status.');
        const recovered=context.coordination.retryHeldSettingsTransitionRequest({
          projectId:target.project_id,requestId,idempotencyKey:commandKey,expectedActivationId:activationId,
          expectedHold,allowNew:Boolean(target.eligible),
        });
        if(!recovered.accepted)throw Error(target.eligible
          ? 'This step is still held. Review its current session status before retrying.'
          : 'This step changed. Refresh the run to see the current status.');
        return recovered;
      })();
      notify();
      return {accepted:result.accepted};
    }catch(error){return reply.code(409).send({error:error instanceof Error?error.message:'Step recovery failed'});}
  });
  app.delete<{ Params: { id: string } }>('/api/branches/:id', async (request, reply) => {
    try { const result=await context.installations.delete(request.params.id); await sources.refresh();notify();return reply.code(result.pending?202:200).send(result); }
    catch (error) { return reply.code(409).send({ error: describeBranchDeletionFailure(error) }); }
  });
  app.get<{ Params: { id: string; versionId: string } }>('/api/branches/:id/versions/:versionId', async (request, reply) => branches.version(request.params.id, request.params.versionId) ?? reply.code(404).send({ error: 'Branch version not found' }));
  app.get<{ Params: { id: string }; Querystring: { before?: string; state?: string | string[]; mergeFor?:string } }>('/api/branches/:id/executions', async (request, reply) => {
    try {
      const items=branches.listExecutions(request.params.id,request.query.before,request.query.state,request.query.mergeFor);
      return context.deploymentAdmission?.().paused
        ? items.map(item=>item.state==='queued'&&!item.stopping?{...item,deploymentPaused:true}:item)
        : items;
    }
    catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : 'Invalid history cursor' }); }
  });
  app.get<{ Params: { id: string; digest: string } }>('/api/branches/:id/results/:digest', (request, reply) => {
    const {id,digest}=request.params;
    const content=readPublishedBranchResult(store.sqlite,id,digest);
    if(content===undefined)return reply.code(404).send({error:'Published result not found'});
    return reply.type('application/json').header('Cache-Control','private, no-store')
      .header('Content-Disposition',`attachment; filename="result-${digest.slice(0,12)}.json"`).send(content);
  });
  app.get<{ Params: { id: string } }>("/api/branch-executions/:id/operations", async (request, reply) => {
    const execution=branches.execution(request.params.id);
    return execution?branchOperationalSummary(store.sqlite,execution,context.providerStatus,true,context.coordination,
      (activationId,projectId,agentId)=>context.workspace?.findNotification(notice=>
        notice.projectId===projectId&&notice.agentId===agentId&&notice.status==='open'&&!notice.recoveredAt&&
        ['blocked','contract_evidence_pending'].includes(notice.workContext?.state??'')&&
        Boolean(notice.workContext?.activationIds?.includes(activationId)),true)?.body,
      context.deploymentAdmission
    ):reply.code(404).send({error:"Execution not found"});
  });
  app.get<{Params:{id:string};Querystring:{cursor?:string;gate?:string}}>('/api/branch-executions/:id/actions',async(request,reply)=>{
    try{const page=branches.currentActions(request.params.id,request.query.cursor,context.workspace,request.query.gate);return page?previewBranchExecutionActions(page):reply.code(404).send({error:'Branch execution not found'});}
    catch(error){const message=error instanceof Error?error.message:'Invalid execution actions cursor';return reply.code(message==='Execution actions changed; reload current actions'?409:400).send({error:message});}
  });
  app.get<{ Params: { id: string };Querystring:{cursor?:string} }>('/api/branch-executions/:id', async (request, reply) => {
    try{const result = branches.detail(request.params.id,request.query.cursor);
    return result ? previewBranchExecutionDetail(result) : reply.code(404).send({ error: 'Branch execution not found' });}catch(error){return reply.code(400).send({error:error instanceof Error?error.message:'Invalid history cursor'})}
  });
  app.get<{ Params: { id: string; stepExecutionId: string }; Querystring: { source?: string } }>('/api/branch-executions/:id/steps/:stepExecutionId/evidence', async (request, reply) => {
    const {id,stepExecutionId}=request.params;
    const evidence=branches.stepEvidence(id,stepExecutionId);
    if(!evidence)return reply.code(404).send({error:'Step evidence not found in this execution'});
    const origin=request.query.source==='job-radar-research'&&jobRadarOperatorOrigin();
    if(origin&&store.sqlite.prepare(
      'SELECT 1 FROM branch_executions e JOIN branches b ON b.id=e.branch_id AND b.deleting=0 WHERE e.id=?'
    ).get(id)){
      reply.header('cache-control','private, no-store');
      return {...evidence,radarResearchReturnUrl:new URL('/#research',origin).href};
    }
    return evidence;
  });
  app.get<{ Params: { id: string }; Querystring: { q?: string; offset?: string } }>('/api/branch-executions/:id/map-items/search', async (request, reply) => {
    try { const found=branches.searchMapItems(request.params.id,request.query.q??'',request.query.offset===undefined?0:Number(request.query.offset));return found?{...found,items:found.items.map(item=>({...item,input:Array.from(item.input).slice(0,128).join('')+(Array.from(item.input).length>128?'…':''),...(item.result?.output?{result:{...item.result,output:Array.from(item.result.output).slice(0,128).join('')+(Array.from(item.result.output).length>128?'…':'')}}:{})}))}:reply.code(404).send({error:'Execution not found'}); }
    catch(error){return reply.code(400).send({error:(error as Error).message})}
  });
  app.get<{ Params: { id: string; itemId: string } }>('/api/branch-executions/:id/map-items/:itemId/evidence', async (request, reply) =>
    branches.mapItemEvidence(request.params.id,request.params.itemId) ?? reply.code(404).send({error:'Map item not found in this execution'}));
  app.get<{ Params: { id: string };Querystring:{cursor?:string} }>('/api/branch-executions/:id/full-detail', async (request, reply) => {
    try { return branches.detail(request.params.id,request.query.cursor) ?? reply.code(404).send({error:'Execution not found'}); }
    catch(error){return reply.code(400).send({error:(error as Error).message})}
  });
  app.get<{ Params: { id: string } }>('/api/branch-executions/:id/input', async (request, reply) => {
    const execution=branches.execution(request.params.id);return execution?{input:execution.input}:reply.code(404).send({error:'Execution not found'});
  });
  app.get<{ Params: { id: string } }>('/api/branch-executions/:id/result', async (request, reply) => {
    const execution=branches.execution(request.params.id);
    return execution ? {output:execution.output??null} : reply.code(404).send({error:'Branch execution not found'});
  });
  app.get<{ Params: { id: string; bundleId: string } }>('/api/branch-executions/:id/result-bundles/:bundleId', async (request, reply) => {
    const result=branches.resultBundle(request.params.bundleId);
    return result?.executionId===request.params.id?result:reply.code(404).send({error:'Result bundle not found in this execution'});
  });
  app.post<{ Params: { id: string } }>('/api/branch-executions/:id/cancel', async (request, reply) => {
    try { branches.cancel(request.params.id); notify(); const detail=branches.detail(request.params.id);return detail?previewBranchExecutionDetail(detail):undefined; }
    catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : 'Cancellation failed' }); }
  });
}
