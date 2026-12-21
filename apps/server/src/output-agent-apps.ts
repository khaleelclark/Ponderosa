import {createHash,randomUUID} from 'node:crypto';
import {stableJson} from '@ponderosa/agents';
import type {PortableOutputRoleDto,OutputRoleImportReviewDto} from '@ponderosa/core';
import type {AgentStore,BranchStore,WorkspaceStore} from '@ponderosa/agents';
import {normalizeAssistantTimeZone} from '@ponderosa/core';
import type {AssistantStatusDto,OutputAgentAppDto,AgentPortablePackageDto} from '@ponderosa/core';
import type {ChatCreator} from './routes/projects.js';
import type {BranchPackageEngine} from './routes/agent-packages.js';
import {normalizeTriggerSourceConfig} from './branch-trigger-service.js';

class OutputAppUnavailableError extends Error {}
const defaultCheckInstructions='Call ponderosa_assistant_check to check granted Projects for explicit completed work and issues. It publishes a bounded deduplicated report through notification settings. If it reports no changes or deferred, stay quiet. Do not repeat its published digest. Complete this workflow Request with ponderosa_update_request after checking.';

/** Local roles live in the existing canonical workspace journal; Agent imports carry no role authority. */
export class OutputAgentApps {
  private pending?:Promise<AssistantStatusDto>;
  private waitingForProvider=false;
  constructor(private store:AgentStore,private branches:BranchStore,private workspace:WorkspaceStore,
    private createChat:ChatCreator,private packageEngine:BranchPackageEngine,
    private engine:(preferred?:string)=>Promise<{engine:string;model:string}|undefined>,private publishSince?:(cursor:number)=>void){}
  private roles(){return this.workspace.getPreferences().outputApps??{agentIds:[],speakerAgentId:null,initialized:false};}
  private write(patch:Partial<NonNullable<ReturnType<WorkspaceStore['getPreferences']>['outputApps']>>){
    const cursor=this.workspace.cursor();
    this.workspace.updatePreferences({outputApps:{...this.roles(),...patch,...(!Object.keys(patch).every(key=>key==='importReviews')?{roleEpoch:(this.roles().roleEpoch??0)+1}:{})}});
    try{this.publishSince?.(cursor);}catch{/* Journal success is durable; notification is recoverable. */}
  }
  portableRoles(ids:string[]):PortableOutputRoleDto[]{
    const roles=this.roles();return ids.filter(id=>roles.agentIds.includes(id)).flatMap(id=>{try{this.owner(id);return [{ref:id,output:true,speaker:roles.speakerAgentId===id}];}catch(error){if(!(error instanceof OutputAppUnavailableError))throw error;return [];}});
  }
  private roleState(){return stableJson({epoch:this.roles().roleEpoch??0,speaker:this.status().app?.agentId??null,setup:this.roles().setup?.key??null});}
  reviewImport(targets:PortableOutputRoleDto[],binding:string,eligible:boolean,mapping:Record<string,string>={},keepInactive=false):OutputRoleImportReviewDto {
    this.reconcileCompletedImports();
    const reviews={...this.roles().importReviews};
    for(const [key,value]of Object.entries(reviews)){
      const creation=value.operationId?this.store.getAgentCreationOperation(value.operationId):undefined;
      const plan=value.operationId?this.store.sqlite.prepare('SELECT state FROM branch_installation_plans WHERE id=?').get(value.operationId) as {state:string}|undefined:undefined;
      if((!value.operationId&&Date.parse(value.createdAt)<Date.now()-86400000)||creation?.status==='rolled_back'||(creation?.status==='completed'&&(creation.result as {outputRoleFinalization?:{done?:boolean}}|undefined)?.outputRoleFinalization?.done)||(plan&&['canceled','expired','review_required'].includes(plan.state)&&!value.applied))delete reviews[key];
    }
    if(Object.keys(reviews).length>=64)throw new Error('Too many pending output-role reviews; finish existing imports');
    const current=this.status().app?.agentId,proposed=targets.find(t=>t.speaker),same=proposed&&mapping[proposed.ref]===current;
    const collision=Boolean(proposed&&current&&!same),pending=Boolean(proposed&&this.roles().setup&&!same),inactive=!eligible||collision||pending||keepInactive;
    const warning=[collision?'You already have a Ponderosa speaker. The imported speaker will be disabled.':undefined,!eligible?'Output and speaker roles remain inactive in this Core Chat.':undefined,pending?'Assistant setup is pending. The imported speaker will be disabled.':undefined,keepInactive&&!collision&&!pending?'The previously reviewed imported speaker remains disabled.':undefined].filter(Boolean).join(' ')||undefined;
    const review:OutputRoleImportReviewDto={id:randomUUID(),warning,inactive,speaker:proposed?(inactive?'inactive':'activate'):'unchanged',targets};
    reviews[review.id]={binding,state:this.roleState(),targetEpochs:Object.fromEntries(targets.map(target=>[target.ref,this.roles().agentEpochs?.[mapping[target.ref]??'']??0])),eligible,createdAt:new Date().toISOString(),review};this.write({importReviews:reviews});return review;
  }
  checkImport(id:string,binding:string,operationId?:string){
    const entry=this.roles().importReviews?.[id];
    if(!entry||entry.binding!==binding||(entry.operationId&&entry.operationId!==operationId))throw Object.assign(new Error('Output role review changed; review the package again'),{statusCode:409});
    if(!entry.applied&&entry.review.speaker!=='inactive'&&entry.state!==this.roleState())throw Object.assign(new Error('Ponderosa speaker state changed; review the package again'),{statusCode:409});
    return entry;
  }
  reReviewImport(id:string,binding:string,operationId:string,mapping:Record<string,string>){
    const old=this.roles().importReviews?.[id];if(!old||old.binding!==binding||old.operationId!==operationId||old.applied)throw new Error('Import does not need a new role review');
    return this.reviewImport(old.review.targets,binding,old.eligible,mapping,old.review.speaker==='inactive');
  }
  abandonReview(id:string){const entry=this.roles().importReviews?.[id];if(!entry||entry.applied)return;const reviews={...this.roles().importReviews};delete reviews[id];this.write({importReviews:reviews});}
  claimImport(id:string,binding:string,operationId:string){const entry=this.checkImport(id,binding,operationId);if(!entry.operationId)this.write({importReviews:{...this.roles().importReviews,[id]:{...entry,operationId}}});}
  finalizeImport(id:string,binding:string,operationId:string,mapping:Record<string,string>){
    const entry=this.checkImport(id,binding,operationId);if(entry.applied)return;
    if(entry.operationId!==operationId)throw new Error('Output role import is not durably claimed');
    const roles=this.roles(),ids=new Set(roles.agentIds);let speaker=roles.speakerAgentId;
    if(entry.eligible)for(const target of entry.review.targets){
      const local=mapping[target.ref];if((roles.agentEpochs?.[local??'']??0)!==(entry.targetEpochs[target.ref]??0))throw Object.assign(new Error('An imported output designation changed; review the roles again'),{statusCode:409});
    }
    const agentEpochs={...roles.agentEpochs};
    if(entry.eligible)for(const target of entry.review.targets){
      const local=mapping[target.ref];if(!local)throw new Error('Imported output role mapping is incomplete');this.owner(local,operationId);
      agentEpochs[local]=(agentEpochs[local]??0)+1;
      if(target.output)ids.add(local);else ids.delete(local);
      if(speaker===local&&!target.speaker){this.pauseOnSpeakerRemoval(this.get(local));speaker=null;}
      if(target.speaker&&entry.review.speaker==='activate'){
        const current=this.status().app?.agentId;if(current&&current!==local)throw Object.assign(new Error('Ponderosa speaker changed; review the package again'),{statusCode:409});speaker=local;
      }
    }
    // Pin the report cursor once before the journal boundary; retry never resets it.
    this.initializeReportScan(speaker);
    // Role effects and applied marker share ONE journal append, never a SQLite callback.
    this.write({agentIds:[...ids],agentEpochs,speakerAgentId:speaker,initialized:speaker?true:roles.initialized,importReviews:{...roles.importReviews,[id]:{...entry,applied:true}}});
  }
  finishImport(id:string){
    let entry=this.roles().importReviews?.[id];if(!entry?.applied)return;
    if(entry.completionNotificationAfter===undefined){
      const cursor=this.workspace.cursor(),reviews={...this.roles().importReviews,[id]:{...entry,completionNotificationAfter:cursor}};
      this.workspace.updatePreferences({outputApps:{...this.roles(),importReviews:reviews}});
      entry=this.roles().importReviews?.[id];if(!entry?.applied)throw new Error('Output completion marker unavailable');
    }
    const cursor=entry.completionNotificationAfter;
    if(!Number.isSafeInteger(cursor)||cursor!<0)throw new Error('Output completion notification cursor invalid');
    this.publishSince?.(cursor!);
    const reviews={...this.roles().importReviews};delete reviews[id];this.write({importReviews:reviews});
  }
  reconcileCompletedImports():void{
    for(const [id,entry] of Object.entries(this.roles().importReviews??{})){
      if(!entry.applied||!entry.operationId)continue;
      const plan=this.store.sqlite.prepare('SELECT state FROM branch_installation_plans WHERE id=?').get(entry.operationId) as {state:string}|undefined;
      if(plan){if(plan.state==='completed')this.finishImport(id);continue;}
      const operation=this.store.getAgentCreationOperation(entry.operationId),intent=(operation?.result as {outputRoleFinalization?:{reviewId?:string;done?:boolean}}|undefined)?.outputRoleFinalization;
      if(operation?.status==='completed'&&intent?.done===true&&intent.reviewId===id)this.finishImport(id);
    }
  }
  /** Remove only role effects of exact plan-owned Agents already deleted by
   * an explicitly canceled Branch deletion. Later role edits win. */
  finishCanceledBranchImport(id:string,binding:string,planId:string,mapping:Record<string,string>){
    const entry=this.roles().importReviews?.[id];if(!entry)return;
    const plan=this.store.sqlite.prepare("SELECT preview_json FROM branch_installation_plans p JOIN branches b ON b.id=p.branch_id WHERE p.id=? AND p.state='canceling' AND b.deleting=1").get(planId) as {preview_json:string}|undefined;
    if(!plan||entry.operationId!==planId||entry.binding!==binding)throw new Error('Canceled Output review ownership changed');
    const saved=JSON.parse(plan.preview_json) as {published?:boolean;binding?:string;review?:{id:string};mapping?:Record<string,string>};
    if(!saved.published||saved.binding!==binding||saved.review?.id!==id||stableJson(saved.mapping)!==stableJson(mapping))throw new Error('Canceled Output plan evidence changed');
    const roles=this.roles(),deleted=new Set<string>();
    if(entry.applied&&entry.eligible)for(const target of entry.review.targets){
      const agent=mapping[target.ref];
      if(agent&&(roles.agentEpochs?.[agent]??0)===(entry.targetEpochs[target.ref]??0)+1&&
        this.store.sqlite.prepare("SELECT 1 FROM branch_installation_resources WHERE staging_plan_id=? AND local_id=? AND agent_ref!='' AND state='deleted'").get(planId,agent))deleted.add(agent);
    }
    const reviews={...roles.importReviews};delete reviews[id];
    this.write({importReviews:reviews,...(deleted.size?{agentIds:roles.agentIds.filter(agent=>!deleted.has(agent)),
      speakerAgentId:roles.speakerAgentId&&deleted.has(roles.speakerAgentId)?null:roles.speakerAgentId}:{})});
  }
  private initializeReportScan(id:string|null){if(id)this.store.sqlite.prepare('INSERT OR IGNORE INTO assistant_report_scan(speaker_agent_id,after_sequence) SELECT ?,COALESCE(MAX(sequence),0) FROM assistant_status_sources').run(id);}
  private owner(id:string,finalizingPlanId?:string){
    const agent=this.store.getAgent(id),chat=agent&&this.store.getConversation(agent.conversationId??'');
    if(!agent||!chat?.branchId||chat.executionId||!this.store.sqlite.prepare('SELECT 1 FROM branches WHERE id=? AND deleting=0').get(chat.branchId)||
      this.store.sqlite.prepare('SELECT 1 FROM project_deletion_pending WHERE project_id=?').get(chat.projectId)||
      this.store.sqlite.prepare(`SELECT 1 FROM agent_deletion_pending WHERE agent_id=?`).get(id)||
      this.store.sqlite.prepare(`SELECT 1 FROM conversation_deletion_receipts WHERE conversation_id=?`).get(chat.id)||
      this.store.sqlite.prepare(`SELECT 1 FROM branch_installation_resources r WHERE r.local_id IN (?,?) AND (r.state!='active' OR (r.staging_plan_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM branch_installation_plans p WHERE p.id=r.staging_plan_id AND (p.state='completed' OR (p.id=? AND p.state='applying' AND json_extract(p.preview_json,'$.published')=1)))))`).get(id,chat.id,finalizingPlanId??null))throw new OutputAppUnavailableError('Output Agent is unavailable');
    return {agent,chat};
  }
  get(id:string):OutputAgentAppDto{
    if(!this.roles().agentIds.includes(id))throw new OutputAppUnavailableError('Output Agent is not designated');
    const {agent,chat}=this.owner(id),branch=this.branches.getBranch(chat.branchId!)!,trigger=this.branches.trigger(branch.id);
    const config=trigger?.sourceKind==='schedule'?trigger.sourceConfig as import('@ponderosa/core').TriggerScheduleConfig:undefined;
    const revision=this.store.sqlite.prepare('SELECT configuration_revision revision FROM branches WHERE id=?').get(branch.id) as {revision:number};
    const settingsRevision=createHash('sha256').update(stableJson({versionId:branch.versionId,bindingRevisionId:branch.bindingRevisionId,configurationRevision:revision.revision,enabled:branch.enabled,
      trigger:trigger?{id:trigger.id,enabled:trigger.enabled,sourceKind:trigger.sourceKind,sourceConfig:trigger.sourceConfig}:null})).digest('hex');
    return {agentId:id,branchId:branch.id,projectId:chat.projectId,chatId:chat.id,title:agent.title,role:agent.role,url:`/apps/${encodeURIComponent(id)}`,
      speaker:this.roles().speakerAgentId===id,versionId:branch.versionId,bindingRevisionId:branch.bindingRevisionId,settingsRevision,model:agent.model??undefined,engine:agent.activeEngine,
      runtimeSettings:{activeEngine:agent.activeEngine,model:agent.model??null,effort:agent.effort??null,speed:agent.speed??null},
      pauseOnSpeakerRemoval:Boolean(branch.versionId&&this.branches.version(branch.id,branch.versionId)?.definition.policy.pauseOnSpeakerRemoval),automatic:Boolean(trigger?.enabled&&branch.enabled),triggerKind:trigger?.sourceKind??'manual',...(config?{schedule:config}:{}),...(config?.scheduleKind==='interval'?{everyMs:config.everyMs}:{})};
  }
  private pause(app:OutputAgentAppDto){
    const trigger=this.branches.trigger(app.branchId);
    if(trigger?.enabled)this.branches.triggers.updateTriggerDefinition(trigger.id,{enabled:false});
  }
  private pauseOnSpeakerRemoval(app:OutputAgentAppDto){
    if(app.versionId&&this.branches.version(app.branchId,app.versionId)?.definition.policy.pauseOnSpeakerRemoval===true)this.pause(app);
  }
  designate(id:string,enabled:boolean,speaker=false):OutputAgentAppDto|undefined{
    this.owner(id);
    const roles=this.roles();
    if(speaker&&!enabled)throw new Error('A speaker must be an output Agent');
    if(speaker&&roles.speakerAgentId&&roles.speakerAgentId!==id){
      let existing:OutputAgentAppDto|undefined;
      try{existing=this.get(roles.speakerAgentId);}catch(error){if(!(error instanceof OutputAppUnavailableError))throw error;}
      if(existing)throw new Error('A Ponderosa speaker already exists. Remove its speaker role first.');
    }
    if(roles.speakerAgentId===id&&!speaker)this.pauseOnSpeakerRemoval(this.get(id));
    this.write({agentEpochs:{...roles.agentEpochs,[id]:(roles.agentEpochs?.[id]??0)+1},agentIds:enabled?[...new Set([...roles.agentIds,id])]:roles.agentIds.filter(value=>value!==id),
      speakerAgentId:speaker?id:roles.speakerAgentId===id?null:roles.speakerAgentId,initialized:speaker||roles.initialized,...(speaker?{setupError:undefined}:{})});
    if(speaker)this.initializeReportScan(id);
    return enabled?this.get(id):undefined;
  }
  saveTimeZone(value: unknown, initialize: boolean): AssistantStatusDto {
    const timeZone = normalizeAssistantTimeZone(value);
    if (!timeZone) throw new Error('Enter a valid IANA time zone.');
    const current = this.workspace.getPreferences().assistantTimeZone;
    if (current === timeZone || (initialize && current)) return this.status();
    const cursor = this.workspace.cursor();
    this.workspace.updatePreferences({assistantTimeZone: timeZone});
    try { this.publishSince?.(cursor); } catch {/* The preference is already durable. */}
    return this.status();
  }
  status():AssistantStatusDto{
    const roles=this.roles();let app:OutputAgentAppDto|undefined;
    if(roles.speakerAgentId)try{app=this.get(roles.speakerAgentId);}catch(error){if(!(error instanceof OutputAppUnavailableError))throw error;}
    return {enabled:Boolean(app),initialized:roles.initialized,timeZone:this.workspace.getPreferences().assistantTimeZone,...(app?{app}:{}),
      ...(!app&&this.waitingForProvider?{waitingForProvider:true}:roles.setupError?{setupError:roles.setupError}:{})};
  }
  defaultScheduledCheck(branchId:string):OutputAgentAppDto|undefined {
    const app=this.status().app;
    if(!app||app.branchId!==branchId||!app.versionId||!app.bindingRevisionId||app.triggerKind!=='schedule')return;
    const definition=this.branches.version(branchId,app.versionId)?.definition;
    const step=definition?.steps[0];
    if(definition?.steps.length===1&&definition.entry==='speaker'&&step?.kind==='agent'&&
        step.target.kind==='persistent_agent'&&step.target.ref==='speaker'&&step.instructions===defaultCheckInstructions&&
        this.branches.bindingRevision(branchId,app.bindingRevisionId)?.agents.speaker===app.agentId)return app;
  }
  disable(){
    this.waitingForProvider=false;
    const roles=this.roles();let app:OutputAgentAppDto|undefined;
    if(roles.speakerAgentId)try{app=this.get(roles.speakerAgentId);}catch(error){if(!(error instanceof OutputAppUnavailableError))throw error;}
    if(app)this.pause(app);
    this.write({agentEpochs:{...roles.agentEpochs,...(roles.speakerAgentId?{[roles.speakerAgentId]:(roles.agentEpochs?.[roles.speakerAgentId]??0)+1}:{})},speakerAgentId:null,initialized:true,setup:undefined,setupError:undefined});return this.status();
  }
  /** Human-confirmed role move; one workspace append prevents an observable two-speaker state. */
  moveSpeaker(id:string,expectedSpeakerId:string|null):AssistantStatusDto {
    this.owner(id);
    if(this.pending)throw new Error('Assistant setup is still finishing. Try moving the speaker after setup settles.');
    const roles=this.roles(),current=this.status().app;
    if((current?.agentId??null)!==expectedSpeakerId)throw Object.assign(new Error('Ponderosa speaker changed. Reload settings.'),{statusCode:409});
    if(current?.agentId===id)return this.status();
    const prior=current?this.branches.trigger(current.branchId):undefined;
    if(current)this.pauseOnSpeakerRemoval(current);
    try{
      this.initializeReportScan(id);
      this.write({agentIds:[...new Set([...roles.agentIds,id])],speakerAgentId:id,initialized:true,setup:undefined,setupError:undefined,
        agentEpochs:{...roles.agentEpochs,[id]:(roles.agentEpochs?.[id]??0)+1,...(current?{[current.agentId]:(roles.agentEpochs?.[current.agentId]??0)+1}:{})}});
    }catch(error){
      if(prior&&this.branches.trigger(current!.branchId)?.enabled!==prior.enabled)try{this.branches.triggers.updateTriggerDefinition(prior.id,{enabled:prior.enabled});}catch(cleanup){throw new AggregateError([error,cleanup],'Speaker move failed and prior schedule restoration failed');}
      throw error;
    }
    return this.status();
  }
  initialize(force=false):Promise<AssistantStatusDto>{
    if(this.pending)return this.pending;
    if(this.status().enabled||(!force&&this.roles().initialized))return Promise.resolve(this.status());
    const operation=this.createDefault(force).then(status=>{if(status.enabled&&this.roles().setupError)this.write({setupError:undefined});return status.enabled?{...status,setupError:undefined}:status;},error=>{
      this.waitingForProvider=false;
      try{this.write({setupError:{message:error instanceof Error?error.message:String(error),at:new Date().toISOString()}});}catch(reportError){throw new AggregateError([error,reportError],'Assistant setup and failure recording failed');}throw error;
    });
    this.pending=operation;
    return operation.finally(()=>{if(this.pending===operation)this.pending=undefined;});
  }
  private async createDefault(force:boolean):Promise<AssistantStatusDto>{
    let setup=this.roles().setup;
    const roleEpoch=this.roles().roleEpoch;
    const ready=await this.engine(setup?.engine);
    if(this.roles().roleEpoch!==roleEpoch||(!force&&this.roles().initialized))return this.status();
    this.waitingForProvider=!ready;
    if(!ready)return this.status();
    if(!setup){
      const {engine,model}=ready;
      const defaults=this.workspace.getPreferences().engineDefaults?.[engine];
      const key=randomUUID(),branch=this.branches.create('Assistant',`assistant-${key}`);
      setup={key,branchId:branch.id,engine,model,effort:defaults?.effort,createdAt:branch.createdAt};this.write({setup});
    }
    const {key,branchId,engine}=setup;
    const pkg:AgentPortablePackageDto={schema:'ponderosa.agent-package.v1',mode:'template',kind:'agent',exportedAt:setup.createdAt,sourceLabel:'Assistant',rootRef:'speaker',agents:[{
      ref:'speaker',title:'Assistant',engine,...(setup.model?{model:setup.model}:{}),...(setup.effort?{effort:setup.effort}:{}),
      role:'You are Assistant, the user’s personal assistant in Ponderosa. Use only access granted by the human. Report completed work and issues concisely; do not repeat unchanged updates. A scheduled check is a request to inspect available project status, not permission to expand access.',
      managementPermissions:{allowAutomaticDescendantDeletion:false,allowAutomaticDescendantReorganization:false}}]};
    this.packageEngine.validateAgent(pkg,{[engine]:engine});
    const chat=await this.createChat({label:'Assistant',defaultEngine:engine},`assistant-chat-${key}`,{branchId});
    const imported=await this.packageEngine.importAgent(chat.projectId,chat.id,pkg,{[engine]:engine},`assistant-agent-${key}`);
    if(this.roles().setup?.key!==key)return this.status(); // A human disabled it while provisioning.
    if(this.status().enabled){this.write({setup:undefined});return this.status();}
    const branch=this.branches.getBranch(branchId)!;
    if(!branch.versionId){
      const config={scheduleKind:'interval' as const,everyMs:600000,startsAt:new Date(Date.now()+600000).toISOString(),whenRunning:'update_current' as const};
      const normalized=normalizeTriggerSourceConfig('schedule',config);
      this.branches.deploy({chatId:'',branchId,expectedVersionId:'',idempotencyKey:`assistant-workflow-${key}`,definition:{schema:'ponderosa.branch.v1',name:'Assistant',trigger:{kind:'schedule',configRef:'check'},entry:'speaker',steps:[{id:'speaker',kind:'agent',target:{kind:'persistent_agent',ref:'speaker'},instructions:defaultCheckInstructions,requireUserCommunication:false}],controls:[],edges:[],policy:{pauseOnSpeakerRemoval:true,maxConcurrentExecutions:1,failure:{action:'stop'}}},bindings:{agents:{speaker:imported.rootAgentId},directories:{},triggers:{check:{sourceConfig:config,enabled:true}}}},new Date().toISOString(),{sourceConfig:normalized.config,nextFireAt:normalized.nextFireAt});
    }
    this.designate(imported.rootAgentId,true,true);this.write({setup:undefined});return this.status();
  }
}
