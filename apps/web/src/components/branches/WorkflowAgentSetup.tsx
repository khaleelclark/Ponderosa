import {WorkflowInspectorPage} from './WorkflowInspectorPage';
import {useAgentHealth} from '../../hooks/queries';
import {mergeAgentStatuses} from '../../agents';
import {queryKeys} from '../../queryKeys';
import {useRef,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {Alert,Button,Stack,Typography} from '@mui/material';
import type {AgentDto,BranchContextDto,ConversationDto,EngineDto} from '@ponderosa/core';
import {AgentCreateForm} from '../AgentCreateDialog';
import {AgentRoleSettings} from '../AgentDetail.settings';
import {AgentsTab} from '../AgentsTab';
import {NewChatComposer} from '../NewChatComposer';
import {createClientId} from '../../clientId';
import {realApi,requestJson} from '../../api/real';
import {ensureCreationAttemptPersisted,isOrdinaryPendingChatAttempt,mayRecordCreationReceipt,mayRetryCreationAttempt,readCreationAttempts,readDurableChatAttempts,sameCreationAttempt,sameCreationOwner,saveCreationAttempts,submitCreationAttempt,withChatCreationReceipt,type ChatCreationAttempt} from '../chatCreationAttempts';
import {ApiRequestError} from '../../api/types';
import {engineIsAvailable} from '../../conversationEngine';
import type {AgentSetupRequest} from './AgentStepFields';
/** Real-resource creation composes the shared Chat, Agent and team owners; it never publishes a workflow. */
interface WorkflowAgentSetupProps {
 branchId:string;chatId:string;request:AgentSetupRequest;targetBinding?:string;engines:EngineDto[];
 onComplete(agent:AgentDto):void;onClose():void;onPendingChange(pending:boolean):void;
}
export function WorkflowAgentSetup(props:WorkflowAgentSetupProps):JSX.Element {
 return props.request.kind==='agent'?<NewWorkflowAgent {...props}/>:<WorkflowTeamSetup {...props}/>;
}

function NewWorkflowAgent({branchId,chatId,request,targetBinding,onComplete,onClose,onPendingChange}:WorkflowAgentSetupProps):JSX.Element {
 const client=useQueryClient(),locked=useRef(false),[pending,setPending]=useState(false);
 const owner={product:'branches' as const,branchId};
 const belongs=(item:ChatCreationAttempt)=>item.origin==='workflow_agent_setup'&&sameCreationOwner(item.owner,owner);
 const [retained,setRetained]=useState(()=>readCreationAttempts().find(belongs));
 const requestedId=retained?.chat?.id??chatId;
 const providers=useQuery({queryKey:['engines'],queryFn:()=>realApi.listEngines()});
 const context=useQuery({queryKey:['branch-context',requestedId],queryFn:()=>requestJson<BranchContextDto>(`/api/branches/contexts/${requestedId}`),enabled:Boolean(requestedId)});
 const contexts=useQuery({queryKey:['branch-chats',branchId],queryFn:()=>requestJson<BranchContextDto[]>(`/api/branches/${branchId}/chats`)});
 const eligible=(chat?:ConversationDto):chat is ConversationDto=>Boolean(chat?.branchId===branchId&&!chat.executionId&&!chat.deletedAt&&!chat.archivedAt&&!chat.archivePending);
 const missingContext=context.error instanceof ApiRequestError&&[404,410].includes(context.error.status);
 const contextError=requestedId&&!missingContext?context.error:undefined;
 const checkingCurrent=Boolean(requestedId&&context.isPending);
 const preferred=eligible(context.data)?context.data:undefined;
 const chat=preferred??(!checkingCurrent&&!contextError?contexts.data?.find(item=>item.id!==requestedId&&eligible(item)):undefined);
 const waiting=checkingCurrent||!chat&&contexts.isPending;
 const destinationError=contextError??(!chat?contexts.error:undefined);
 const ready=Boolean(providers.isSuccess&&!destinationError&&(!waiting||retained&&!retained.chat));
 const reportPending=(value:boolean)=>{locked.current=value;setPending(value);onPendingChange(value)};
 const close=()=>{if(!locked.current)onClose()};
 const prepare=async(engine:string)=>{
  const journal=readDurableChatAttempts();
  const existing=journal.filter(belongs);
  if(existing.length>1)throw new Error('More than one workflow Chat request is saved. Resolve the earlier requests before creating an Agent.');
  const saved=existing[0];
  if(saved?.chat){
   if(preferred?.id===saved.chat.id&&preferred.projectId===saved.chat.projectId)return saved.chat;
   throw new Error('The prepared workflow Chat is no longer available. Retry loading the Chat.');
  }
  if(!saved&&chat)return chat;
  const attempt=saved??{key:createClientId(),owner,origin:'workflow_agent_setup' as const,input:{label:'Workflow Chat',defaultEngine:engine}};
  if(!ensureCreationAttemptPersisted(attempt)||!mayRetryCreationAttempt(readDurableChatAttempts(),attempt))throw new Error('The workflow Chat request could not be saved. Retry before creating an Agent.');
  let created:ConversationDto;
  try{created=await submitCreationAttempt(attempt)}catch(error){
   setRetained(attempt);
   throw error;
  }
  if(!eligible(created)||!created.id||!created.projectId)throw new Error('The server did not confirm a persistent workflow Chat.');
  const next=withChatCreationReceipt(attempt,created),latest=readDurableChatAttempts();
  if(!mayRecordCreationReceipt(latest,attempt,created)||!saveCreationAttempts(latest.map(item=>sameCreationAttempt(item,attempt)?next:item)))throw new Error('The workflow Chat receipt could not be saved. Retry the same request.');
  if(created.workingDirectory)client.setQueryData(['branch-context',created.id],created);
  setRetained(next);
  void client.invalidateQueries({queryKey:['branch-chats',branchId]});
  return created;
 };
 const workflowEngines=providers.data?.filter(engine=>!engine.workflowDispatchBlocked)??[];
 const providerFeedback=providers.error?<Alert severity="error" action={<Button onClick={()=>void providers.refetch()}>Retry providers</Button>}>{providers.error.message}</Alert>:providers.isPending?<Typography role="status">Checking providers…</Typography>:!workflowEngines.some(engineIsAvailable)?<Alert severity="warning">Configure an available AI provider that supports workflow steps before creating an Agent.</Alert>:null;
 const chatFeedback=destinationError?<Alert severity="error" action={<Button onClick={()=>void (contextError?context.refetch():contexts.refetch())}>Retry Chat</Button>}>{destinationError.message}</Alert>:waiting?<Typography role="status">Checking workflow Chats…</Typography>:null;
 return <WorkflowInspectorPage title="New Agent" onBack={close} backLabel="Back to step settings" pending={pending}>
  <Stack spacing={2}>
   <AgentCreateForm projects={[]} engines={workflowEngines} fixedProjectId={chat?.projectId} fixedConversationId={chat?.id} workflowSetup
    workflowDestination={{ready,chat,prepare,providerFeedback,chatFeedback,
     attemptKey:'ponderosa.workflow-agent-attempt:'+JSON.stringify([branchId,request.nodeId]),
     target:JSON.stringify([request.target,targetBinding])}} onPendingChange={reportPending} onCancel={close}
    onCreated={(projectId,agent)=>{
     try{
      const journal=readDurableChatAttempts();
      saveCreationAttempts(journal.filter(item=>!belongs(item)||item.chat?.id!==agent.conversationId||item.chat.projectId!==projectId));
     }catch{/* Keep the receipt available if storage cannot be updated. */}
     void client.invalidateQueries({queryKey:['branch-agents',branchId]});
     void client.invalidateQueries({queryKey:queryKeys.agents.health(projectId)});
     onComplete(agent);
    }}/>
  </Stack>
 </WorkflowInspectorPage>;
}

function WorkflowTeamSetup({branchId,chatId,request,engines,onComplete,onClose,onPendingChange}:WorkflowAgentSetupProps):JSX.Element {
 const client=useQueryClient(),[selectedChat,setSelectedChat]=useState(chatId),[root,setRoot]=useState<AgentDto|undefined>(request.kind==='organization'?request.agent:undefined),[memberManager,setMemberManager]=useState<string>(),[editing,setEditing]=useState(request.kind==='edit'?request.agent:undefined),[pending,setPending]=useState(false),locked=useRef(false);
 const owner={product:'branches' as const,branchId};
 const [creationKey]=useState(()=>readCreationAttempts().find(attempt=>isOrdinaryPendingChatAttempt(attempt,owner))?.key??createClientId());
 const context=useQuery({queryKey:['branch-context',selectedChat],queryFn:()=>requestJson<BranchContextDto>(`/api/branches/contexts/${selectedChat}`),enabled:Boolean(selectedChat)});
 const chat=context.data,eligible=chat?.branchId===branchId&&!chat.executionId;
 const project=useQuery({queryKey:['project',chat?.projectId],queryFn:()=>realApi.getProject(chat!.projectId),enabled:eligible});
 const roster=useQuery({queryKey:['branch-step-team',branchId,chat?.projectId],queryFn:()=>realApi.listAgents(chat!.projectId),enabled:Boolean(root&&eligible)});
 const health=useAgentHealth(chat?.projectId,Boolean(root&&eligible));
 const reportPending=(value:boolean)=>{locked.current=value;setPending(value);onPendingChange(value)};
 const close=()=>{if(!locked.current)onClose()};
 const refresh=()=>{void client.invalidateQueries({queryKey:['branch-agents',branchId]});void client.invalidateQueries({queryKey:['branch-step-team',branchId]});void client.invalidateQueries({queryKey:['branch-chats',branchId]});if(chat)void client.invalidateQueries({queryKey:queryKeys.agents.health(chat.projectId)})};
 const back=()=>{if(locked.current)return;if(editing&&root)setEditing(undefined);else if(memberManager)setMemberManager(undefined);else close()};
 return <WorkflowInspectorPage title={editing?'Edit Agent':memberManager?'New Team Agent':root?'Team Setup':request.kind==='organization'?'New Organization':'New Agent'}
  onBack={back} backLabel={editing&&root||memberManager?'Back to team setup':'Back to step settings'} pending={pending}
  actions={root&&!editing&&!memberManager&&<Button variant="contained" disabled={pending||engines.some(engine=>engine.id===root.activeEngine&&engine.workflowDispatchBlocked)} onClick={()=>onComplete(root)}>Use Organization</Button>}>
 <Stack spacing={2}>
  {editing?<><Typography variant="subtitle2">{editing.title}</Typography><AgentRoleSettings agent={editing} onSaved={()=>{refresh();void client.invalidateQueries({queryKey:['branch-step-agent',editing.id]})}}/></>:!selectedChat?<NewChatComposer creationKey={creationKey} owner={owner} inline engines={engines} onPendingChange={reportPending} onCreated={(_projectId,id)=>{setSelectedChat(id);return true}} onCancel={close}/>:context.error?<Alert severity="error" action={<Button onClick={()=>void context.refetch()}>Retry</Button>}>{context.error.message}</Alert>:chat&&!eligible?<Alert severity="error">Choose A Persistent Chat In This Branch Before Creating An Agent.</Alert>:project.error?<Alert severity="error" action={<Button onClick={()=>void project.refetch()}>Retry</Button>}>{project.error.message}</Alert>:!project.data?<Typography role="status">Loading Agent Setup…</Typography>:!root||memberManager?<AgentCreateForm key={memberManager??'root'} projects={[project.data]} engines={engines.filter(engine=>!engine.workflowDispatchBlocked)} fixedProjectId={chat!.projectId} fixedConversationId={chat!.id} initialManagerAgentId={memberManager} workflowSetup onPendingChange={reportPending} onCancel={()=>memberManager?setMemberManager(undefined):close()} onCreated={(_projectId,agent)=>{refresh();if(memberManager){setMemberManager(undefined);return;}if(request.kind==='organization')setRoot(agent);else onComplete(agent)}}/>:<>
   {roster.error&&<Alert severity="error" action={<Button onClick={()=>void roster.refetch()}>Retry</Button>}>{roster.error.message}</Alert>}
   <Stack direction="row" alignItems="center" gap={1}><Typography sx={{flex:1}} fontWeight={600}>{root.title}</Typography><Button onClick={()=>setEditing(root)}>Edit Agent…</Button></Stack>
   <AgentsTab agents={roster.data??[root]} relationshipAgents={roster.data??[root]} projectId={chat!.projectId} engines={engines} conversations={[chat!]} scopeConversationId={chat!.id} organizationRootAgentId={root.id} statusByAgentId={mergeAgentStatuses(roster.data??[root],health.data?.agents??[],new Map())} healthByAgentId={new Map((health.data?.agents??[]).map(agent=>[agent.agentId,agent]))} onOpenAgent={id=>setEditing(roster.data?.find(agent=>agent.id===id))} onOpenAgentSettings={id=>setEditing(roster.data?.find(agent=>agent.id===id))} onNewAgent={managerId=>setMemberManager(managerId??root.id)} selectionAllowed={false} collection={{title:'Team Setup',variant:'embedded'}}/>
  </>}
 </Stack></WorkflowInspectorPage>;
}
