import {WorkspaceQueryError,WorkspaceQueryErrors} from "../WorkspaceQueryError";
import {retryableWorkspaceReadFailure,workspaceRead} from "../../workspaceAvailability";
import {OutputAgentDesignation} from '../OutputAgentDesignation';
import {markWorkspaceResourceUsed} from "../../workspaceRecency";
import {normalizeResetPages,uniqueBy} from "../../collections";
import AddIcon from "@mui/icons-material/Add";
import {NewChatComposer} from "../NewChatComposer";
import {ChatCreationRecovery} from "../ChatCreationRecovery";
import {readCreationAttempts, sameCreationOwner, isOrdinaryPendingChatAttempt} from "../chatCreationAttempts";
import {PrimaryHeaderActionsScope} from '../PrimaryHeaderActions';
import {BranchNotifications} from "./BranchNotifications";
import {useWorkspacePreferences,useWorkspacePreferencesWriter,useNotificationProjection,useRoutedAgent,useBranchChatOwner,useRoutedProject} from '../../hooks/queries';
import {createClientId} from '../../clientId';
import type {BranchRoute} from '../../branchesRouting';
import {useBranchDraftGuard,useBranchNavigationGuard} from './BranchNavigation';
import {ResourceSettingsContext} from '../ResourceSettingsContext';
import {useEffect,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {useQueryClient,useInfiniteQuery} from '@tanstack/react-query';
import {Alert,Box,Button,Dialog,DialogContent,DialogTitle,Autocomplete,CircularProgress,Paper,type PaperProps,Stack,TextField,Typography,useMediaQuery} from '@mui/material';
import type {BranchContextDto,EngineDto} from '@ponderosa/core';
import {requestCollectionPage} from '../../api/real';
import type {ProjectRoute} from '../../routeRegistry';
import type {Route} from '../../routing';
import {ProjectShell} from '../ProjectShell';
import {ProjectBrowserContext,consumeProjectBrowserRequest,useManagedBrowserOff,type ProjectBrowserRequest} from '../ProjectBrowserContext';
import {WorkspaceReadOnlyContext} from '../WorkspaceReadOnlyContext';
import {ApiRequestError} from '../../api/types';
import {AgentCreateSurface} from '../AgentCreateDialog';
import {CapabilityPolicyEditor} from '../CapabilityPolicyEditor';
type ChatOptionsPaperProps=PaperProps & {footer?:ReactNode};
function ChatOptionsPaper({children,footer,...props}:ChatOptionsPaperProps):JSX.Element {
 return <Paper {...props}>{children}{footer}</Paper>;
}
/** Shared interaction surfaces receive scoped transport and navigation from their product shell. */
export function BranchChats({branchId,engines,executionId,branchRoute,onNavigate,notificationAction,enginesLoaded=true,standalone=false,diagnostic=false,browserOverlayHost,browserOverlay,onCloseBrowserOverlay}:{diagnostic?:boolean;browserOverlayHost?:HTMLElement|null;browserOverlay?:Extract<ProjectRoute,{kind:'browser'}>;onCloseBrowserOverlay?():void;branchId:string;engines:EngineDto[];enginesLoaded?:boolean;standalone?:boolean;executionId?:string;branchRoute:BranchRoute;onNavigate(route:BranchRoute,replace?:boolean):boolean;notificationAction?:ReactNode}):JSX.Element {
 const guard=useBranchNavigationGuard();
 const mobile=useMediaQuery('(max-width: 899.95px)');
 const active=useRef(false);useLayoutEffect(()=>{active.current=true;return()=>{active.current=false}},[]);
 const [picker,setPicker]=useState(false),[search,setSearch]=useState('');
 const searchText=search.trim();
 useEffect(()=>{setPicker(false);setSearch('')},[branchId,executionId]);
 const route=branchRoute.workspace;
 const linkedOwner=standalone||diagnostic||Boolean(branchRoute.attentionId);
 const routeAgentId=route&&'agentId'in route?route.agentId:undefined;
 const routedAgent=useRoutedAgent(routeAgentId,standalone);
 const exactAgent=(!routedAgent.isError||retryableWorkspaceReadFailure(routedAgent.error))&&routedAgent.data?.agent.id===routeAgentId?routedAgent.data?.agent:undefined;
 const originatingChatId=route?.kind==='agent'&&route.chatReturn?.conversationId===branchRoute.chatId?branchRoute.chatId:undefined;
 const chatId=linkedOwner?branchRoute.chatId??'':(route&&'conversationId'in route?route.conversationId:undefined)??originatingChatId??(routeAgentId?exactAgent?.conversationId:branchRoute.chatId)??'';
 const setRoute=(workspace:ProjectRoute|undefined,replace=false)=>onNavigate({...branchRoute,attentionId:undefined,workspace},replace);
 const setChatId=(chatId:string)=>onNavigate({...branchRoute,creationKey:undefined,attentionId:undefined,chatId:chatId||undefined,workspace:undefined});
 const openChat=(id:string,projectId:string,replace=false)=>onNavigate({...branchRoute,creationKey:undefined,attentionId:undefined,chatId:id,workspace:{kind:'conversation',projectId,conversationId:id}},replace);
 const [capabilityDirty,setCapabilityDirty]=useState(false);
 useBranchDraftGuard('chat-capabilities',capabilityDirty);
 const client=useQueryClient(),[agentCreate,setAgentCreate]=useState<{projectId:string;conversationId:string;managerAgentId?:string}>(),[agentCreatePending,setAgentCreatePending]=useState(false),[error,setError]=useState('');
 const chatPages=useInfiniteQuery({queryKey:['branch-chats',branchId,executionId,'pages'],initialPageParam:undefined as string|undefined,queryFn:({pageParam})=>requestCollectionPage<BranchContextDto>(`/api/branches/${branchId}/chats?limit=100${executionId?'&executionId='+encodeURIComponent(executionId):''}${pageParam?'&cursor='+encodeURIComponent(pageParam):''}`),getNextPageParam:last=>last.hasMore?last.cursor:undefined,select:normalizeResetPages,enabled:!standalone,refetchInterval:standalone?false:5000});
 const searches=useInfiniteQuery({queryKey:['branch-chats',branchId,executionId,'search',searchText],initialPageParam:undefined as string|undefined,queryFn:({pageParam})=>requestCollectionPage<BranchContextDto>(`/api/branches/${branchId}/chats?limit=100&search=${encodeURIComponent(searchText)}${executionId?'&executionId='+encodeURIComponent(executionId):''}${pageParam?'&cursor='+encodeURIComponent(pageParam):''}`),getNextPageParam:last=>last.hasMore?last.cursor:undefined,select:normalizeResetPages,enabled:picker&&Boolean(searchText),refetchInterval:picker&&searchText?5000:false});
 const chats={...chatPages,data:chatPages.data?uniqueBy(chatPages.data.pages.flatMap(page=>page.items),chat=>chat.id):undefined};
 const choices=searchText?searches:chatPages,choiceRows=uniqueBy(choices.data?.pages.flatMap(page=>page.items)??[],chat=>chat.id);
 const unread=useNotificationProjection([], [...(chats.data??[]).map(chat=>chat.id),...choiceRows.map(chat=>chat.id),...(chatId?[chatId]:[])],[],Boolean(chatId||choiceRows.length));
 const chatUnread=(id:string)=>Boolean(unread.data?.conversations[id]?.totalCount||unread.data?.conversations[id]?.quietUnreadCount);
 const titleCounts=new Map<string,number>();for(const c of choiceRows)titleCounts.set(c.title,(titleCounts.get(c.title)??0)+1);
 const [browserRequest,setBrowserRequest]=useState<ProjectBrowserRequest>(),browserRequestSequence=useRef(0);
 const owner=useBranchChatOwner(chatId||undefined);
 const listedChat=chats.data?.find(c=>c.id===chatId);
 const ownerMatches=!(owner.error instanceof ApiRequestError&&[404,410].includes(owner.error.status))&&owner.data?.id===chatId&&owner.data.branchId===branchId&&(owner.data.executionId??undefined)===(executionId??undefined);
 // A failed background read does not revoke the exact cached Chat owner.
 const linkedOwnerMatches=(!owner.isError||retryableWorkspaceReadFailure(owner.error))&&ownerMatches&&owner.data?.projectId===route?.projectId&&
  (!routeAgentId||exactAgent?.conversationId===chatId&&exactAgent.projectId===route?.projectId);
 const chat=linkedOwner?(linkedOwnerMatches?owner.data:undefined):listedChat??(ownerMatches?owner.data:undefined);
 const projectId=standalone?route?.projectId:chat?.projectId;
 const project=useRoutedProject(projectId);
 const projectReadable=!standalone||!project.isError||retryableWorkspaceReadFailure(project.error);
 const preferences=useWorkspacePreferences(undefined,standalone),preferenceWriter=useWorkspacePreferencesWriter();
 const managedBrowserOff=useManagedBrowserOff(preferences.data?.managedBrowserEnabled);
 useEffect(()=>{if(!branchRoute.creationKey&&!routeAgentId&&!chatId&&chats.data?.length===1){const c=chats.data[0]!;openChat(c.id,c.projectId,true)}},[chatId,chats.data,branchRoute.creationKey,routeAgentId]);
 useEffect(()=>{const context=owner.data,targetExecution=context?.executionId??undefined;if(!linkedOwner&&!owner.isError&&!branchRoute.creationKey&&chatId&&context?.id===chatId&&context.branchId&&(context.branchId!==branchId||targetExecution!==(executionId??undefined)||branchRoute.chatId!==context.id||route?.projectId&&route.projectId!==context.projectId))onNavigate({...branchRoute,branchId:context.branchId,tab:'chats',executionId:targetExecution,chatId:context.id,workspace:route?.kind==='agent'||route?.kind==='projectWork'||route?.kind==='conversation'
  ? {...route,projectId:context.projectId,...('conversationId' in route?{conversationId:context.id}:{})}
  :route?.projectId===context.projectId?route:{kind:'conversation',projectId:context.projectId,conversationId:context.id}},true)},[branchId,chatId,executionId,owner.data,branchRoute.chatId,branchRoute.creationKey,route,linkedOwner,owner.isError]);
 const missingRead=routeAgentId&&!exactAgent?workspaceRead(`agent:${routeAgentId}`,"Agent",routedAgent,false):chatId&&!chat?workspaceRead(`chat:${chatId}`,"Chat",owner,false):chat&&(!project.data||!projectReadable)?workspaceRead(`project:${chat.projectId}`,"Project",project,false):chat&&!preferences.data?workspaceRead("workspace","Preferences",preferences,false):undefined;
 const creationOwner={product:'branches' as const,branchId};
 const creationAttempts=readCreationAttempts();
 const pendingAttempt=creationAttempts.find(item=>isOrdinaryPendingChatAttempt(item,creationOwner));
 const pendingImportAttempts=creationAttempts.filter(item=>sameCreationOwner(item.owner,creationOwner)&&!item.chat&&item.origin==='import_destination');
 const creationAllowed=!standalone&&!diagnostic&&branchRoute.branchId===branchId&&branchRoute.tab==='chats'&&!branchRoute.global&&!executionId;
 const creationKey=creationAllowed?branchRoute.creationKey:undefined;
 const starting=useRef(false),currentRoute=useRef(branchRoute);currentRoute.current=branchRoute;
 useEffect(()=>{starting.current=false},[creationKey]);
 const startChat=()=>{if(!creationAllowed||creationKey||starting.current)return;starting.current=true;if(!onNavigate({...branchRoute,creationKey:pendingAttempt?.key??createClientId()}))starting.current=false;};
 const usedChat=useRef<string>();
 const recordSelectedChatUse=()=>{const current=currentRoute.current,id=!diagnostic&&current.branchId===branchId&&current.tab==='chats'&&!current.global&&!executionId&&ownerMatches?chatId:undefined;if(usedChat.current===id)return;usedChat.current=id;if(id)void markWorkspaceResourceUsed(client,'conversation',id).then(()=>client.invalidateQueries({queryKey:['branch-chats',branchId]}));};
 useEffect(recordSelectedChatUse,[branchId,chatId,ownerMatches,branchRoute.tab,branchRoute.global,branchRoute.branchId,executionId,diagnostic]);
 const chooseChat=(chat:BranchContextDto)=>{const current=currentRoute.current,accepted=current.branchId===branchId&&current.tab==='chats'&&!current.global&&(current.executionId??undefined)===(executionId??undefined)&&openChat(chat.id,chat.projectId);if(accepted){setPicker(false);setSearch('')}return accepted;};
 const created=(projectId:string,conversationId:string)=>{const current=currentRoute.current;if(current.branchId!==branchId||current.tab!=='chats'||current.global||current.executionId||current.creationKey!==creationKey)return false;return onNavigate({...current,creationKey:undefined,chatId:conversationId,workspace:{kind:'conversation',projectId,conversationId}},true);};
 const currentAgentCreate=useRef(agentCreate);currentAgentCreate.current=agentCreate;
 useBranchDraftGuard('agent-create',agentCreatePending);
 useEffect(()=>{if(agentCreate&&agentCreate.conversationId!==chatId){setAgentCreate(undefined);setAgentCreatePending(false)}},[chatId,agentCreate]);
 const closeAgentCreate=()=>{if(!active.current||currentAgentCreate.current!==agentCreate)return false;setAgentCreatePending(false);setAgentCreate(undefined);return true;};
 const [completedNavigation,setCompletedNavigation]=useState<{owner:BranchRoute;next:BranchRoute;created?:boolean}>();
 useEffect(()=>{if(!completedNavigation)return;setCompletedNavigation(undefined);if(active.current&&!agentCreate&&!agentCreatePending&&currentRoute.current===completedNavigation.owner&&onNavigate(completedNavigation.next)===false&&completedNavigation.created)setError('Agent was created. Open it from Agents after saving or discarding the current edits.');},[completedNavigation,agentCreate,agentCreatePending,onNavigate]);
 const agentCreated=(projectId:string,agentId:string)=>{const current=currentRoute.current;void client.invalidateQueries({queryKey:['branch-agents',branchId]});if(!active.current||currentAgentCreate.current!==agentCreate||current.branchId!==branchId||current.tab!=='chats'||current.global||current.executionId||current.chatId!==agentCreate?.conversationId||projectId!==agentCreate?.projectId)return;if(closeAgentCreate())setCompletedNavigation({owner:current,next:{...current,workspace:{kind:'agent',projectId,agentId}},created:true});};
 const resourceDeleted=(removed:Extract<ProjectRoute,{kind:'agent'|'conversation'}>)=>{void client.invalidateQueries({queryKey:['branch-chats',branchId]});void client.invalidateQueries({queryKey:['branch-agents',branchId]});const current=currentRoute.current;if(!active.current||current.branchId!==branchId||current.tab!=='chats'||current.global||current.executionId||removed.projectId!==chat?.projectId||current.chatId!==chat?.id)return;const next=removed.kind==='conversation'&&current.chatId===removed.conversationId?{...current,chatId:undefined,workspace:undefined}:removed.kind==='agent'&&current.workspace?.kind==='agent'&&current.workspace.agentId===removed.agentId?{...current,workspace:{kind:'conversation' as const,projectId:chat!.projectId,conversationId:chat!.id}}:undefined;if(next){setCompletedNavigation({owner:current,next});setCapabilityDirty(false);}};
 const workspaceRoute:ProjectRoute|undefined=chat?(route?.projectId===chat.projectId&&(!executionId||['conversation','agent','workspaceFile','review','projectWork'].includes(route.kind))?route:{kind:'conversation',projectId:chat.projectId,conversationId:chat.id}):undefined;
 const scopedWorkspaceRoute=workspaceRoute?.kind==='agent'&&workspaceRoute.chatReturn&&workspaceRoute.chatReturn.conversationId!==chat?.id
  ? {...workspaceRoute,chatReturn:undefined}:workspaceRoute;
 const navigate=(next:Route,options?:{replace?:boolean})=>{
   if('projectId' in next && next.projectId===chat?.projectId&&(!executionId||['conversation','agent','workspaceFile','review','projectWork'].includes(next.kind)))return setRoute(next as ProjectRoute,options?.replace);
   if(next.kind==='home')return chat&&route?.kind==='browser'?setRoute({kind:'conversation',projectId:chat.projectId,conversationId:chat.id}):setChatId('');
   setError('This view belongs outside the selected Branch Chat.');return false;
 };
 const composedChatTitle=mobile&&!standalone&&!executionId&&!creationKey&&Boolean(chat)&&workspaceRoute?.kind==='conversation';
 const pickerPaperProps:ChatOptionsPaperProps={footer:<Stack spacing={0.5} onMouseDown={event=>event.preventDefault()}>
  {composedChatTitle&&!diagnostic&&<Button variant="contained" startIcon={<AddIcon/>} onClick={()=>{setPicker(false);startChat()}}>New Chat</Button>}
  {choices.isFetchingNextPage&&<Typography role="status" sx={{px:2,py:1}}>Loading more Chats…</Typography>}
  {choices.hasNextPage&&<Button disabled={choices.isFetching} onClick={()=>void choices.fetchNextPage()}>Load More Chats</Button>}
 </Stack>};
 const chatPicker=<Autocomplete options={choiceRows} value={chat??null} getOptionLabel={c=>c.title} getOptionKey={c=>c.id} isOptionEqualToValue={(a,b)=>a.id===b.id} filterOptions={options=>options} disableClearable={Boolean(chat)}
    open={picker} onOpen={()=>setPicker(true)} onClose={(event,reason)=>{if(reason==='selectOption'&&'defaultMuiPrevented'in event&&event.defaultMuiPrevented)return;setPicker(false);if(reason==='selectOption')setSearch('')}} onChange={(event,c)=>{if(c&&!chooseChat(c))(event as {defaultMuiPrevented?:boolean}).defaultMuiPrevented=true}}
    inputValue={picker?search:chat?.title??''} onInputChange={(_event,value,reason)=>{if(reason==='input')setSearch(value)}}
    loading={choices.isPending} loadingText="Loading Chats…" noOptionsText={choices.error?'Chats could not be loaded.':searchText?'No Chats match this search.':'No Chats in this scope.'}
    onHighlightChange={(_event,c,reason)=>{if(reason==='keyboard'&&c?.id===choiceRows.at(-1)?.id&&choices.hasNextPage&&!choices.isFetching&&!choices.error)void choices.fetchNextPage()}}
    slots={{paper:ChatOptionsPaper}} slotProps={{paper:pickerPaperProps,listbox:{onScroll:event=>{const list=event.currentTarget;if(list.scrollHeight-list.scrollTop-list.clientHeight<32&&choices.hasNextPage&&!choices.isFetching&&!choices.error)void choices.fetchNextPage()}}}}
    renderOption={({key,...props},c)=><Box component="li" key={key} {...props}><Box sx={{minWidth:0}}><Typography sx={{overflowWrap:'anywhere',fontWeight:chatUnread(c.id)?800:400}}>{c.title}</Typography>{(titleCounts.get(c.title)??0)>1&&<Typography variant="caption" color="text.secondary" sx={{overflowWrap:'anywhere'}}>{c.id}</Typography>}</Box></Box>}
    renderInput={params=><TextField {...params} size="small" label={executionId?'Execution Chat':composedChatTitle?'Current Chat':'Chat'} placeholder="Search Chats" slotProps={{htmlInput:{...params.inputProps,maxLength:200,title:chat?.title}}} InputProps={{...params.InputProps,sx:{...(composedChatTitle?{minHeight:44}:{}),'& input':{fontWeight:chatId&&chatUnread(chatId)?800:400}},endAdornment:<>{choices.isFetching&&<CircularProgress size={16} aria-label="Loading Chats"/>}{params.InputProps.endAdornment}</>}}/>}
    sx={{flex:1,minWidth:0,maxWidth:360,width:composedChatTitle?'100%':undefined}}/>;
 return <Stack spacing={1} sx={{flex:1,minHeight:0,minWidth:0,overflow:'hidden'}}>
  {!standalone&&!composedChatTitle&&<Stack direction="row" gap={1} alignItems="center" sx={{flexShrink:0,minWidth:0,pt:1}}>
   {chatPicker}
   {!executionId&&!diagnostic&&<Button variant="contained" size="small" startIcon={<AddIcon/>} disabled={Boolean(creationKey)} onClick={startChat} sx={{flexShrink:0,whiteSpace:'nowrap'}}>New Chat</Button>}
   {executionId&&<Button color="inherit" variant="text" size="small" onClick={()=>onNavigate({...branchRoute,executionId:undefined,chatId:undefined,workspace:undefined})}>Persistent Chats</Button>}{notificationAction}
  </Stack>}
  {searchText&&<WorkspaceQueryError read={workspaceRead(`branch:${branchId}:search:${searchText}`,"Chat Search",searches)}/>}
  {creationKey&&<NewChatComposer key={creationKey} creationKey={creationKey} owner={creationOwner} inline engines={engines} enginesLoaded={enginesLoaded} onCreated={created} onCancel={()=>onNavigate({...branchRoute,creationKey:undefined},true)} onConfigureProvider={()=>onNavigate({...branchRoute,global:'providers'})}/>}
  {!creationKey&&creationAllowed&&pendingAttempt&&<Button onClick={startChat}>Retry Opening Chat</Button>}
  {!creationKey&&creationAllowed&&pendingImportAttempts.length>0&&<ChatCreationRecovery key={pendingImportAttempts.map(item=>item.key).join(':')} owner={creationOwner} importOnly onCreated={(projectId,conversationId)=>{void client.invalidateQueries({queryKey:['branch-chats',branchId]});openChat(conversationId,projectId);}}/>}
  <WorkspaceQueryErrors reportOnly={Boolean(missingRead?.error)} reads={[workspaceRead(`agent:${routeAgentId}`,"Agent",routedAgent),workspaceRead(`branch:${branchId}`,"Unread Status",unread),workspaceRead(`branch:${branchId}`,"Chats",chats),workspaceRead(`chat:${chatId}`,"Chat",owner,Boolean(chat)),workspaceRead(`project:${chat?.projectId}`,"Project",project),workspaceRead("workspace","Preferences",preferences)]}/>
  {error&&<Alert severity="error" onClose={()=>setError('')}>{error}</Alert>}
  {missingRead&&Boolean(missingRead.error)&&<WorkspaceQueryError initial read={missingRead}/>}
  {!standalone&&chats.isPending&&<Typography>Loading Chats…</Typography>}{chatId&&owner.isPending&&!listedChat&&<Typography>Locating Chat…</Typography>}
  {chats.isSuccess&&!chats.data?.length&&<Typography color="text.secondary">{executionId?'No temporary Chats. See Persistent Chats for standing Agents.':'No persistent Chats. Script-only workflows need none.'}</Typography>}
  {chats.isSuccess&&(chats.data?.length??0)>1&&!chatId&&<Typography color="text.secondary">Choose a Chat to inspect or work with its Agents.</Typography>}
  {owner.data?.branchId&&(owner.data.branchId!==branchId||(owner.data.executionId??undefined)!==(executionId??undefined))&&<Typography>Opening the Chat’s owning workflow execution…</Typography>}
  {chat&&project.data&&projectReadable&&preferences.data&&<>
   <Box sx={{flex:1,minHeight:0,minWidth:0,display:'flex',flexDirection:'column',overflow:'hidden'}}><WorkspaceReadOnlyContext.Provider value={Boolean(executionId)||diagnostic}><ProjectBrowserContext.Provider value={{projectId:chat.projectId,managedBrowserOff,open:url=>{if(managedBrowserOff)return;setBrowserRequest({url,requestId:++browserRequestSequence.current});setRoute({kind:'browser',projectId:chat.projectId,conversationId:chat.id})},openAgent:(agentId,runId)=>{if(!managedBrowserOff)setRoute({kind:'browser',projectId:chat.projectId,agentId,runId})}}}><ResourceSettingsContext.Provider value={executionId?{}:{render:(kind,id)=><>{kind==='agent'&&<OutputAgentDesignation agentId={id}/>}<CapabilityPolicyEditor key={`${kind}:${id}`} scopeKind={kind} onDirtyChange={setCapabilityDirty} endpoint={`/api/branches/${branchId}/${kind==='chat'?'chats':'agents'}/${id}/capabilities`}/></>,confirmClose:()=>!capabilityDirty||guard(()=>{})}}><PrimaryHeaderActionsScope><ProjectShell directConversation={standalone} conversationTitleControl={composedChatTitle?<Box sx={{flex:1,minWidth:0,py:.5}}>{chatPicker}</Box>:undefined} projectId={chat.projectId} project={project.data} route={scopedWorkspaceRoute!} browserOverlayHost={browserOverlayHost} browserOverlay={browserOverlay} onCloseBrowserOverlay={onCloseBrowserOverlay} engines={engines} preferences={preferences.data}
    onPreferences={patch=>{void preferenceWriter.enqueueAndWait(patch).catch((e:Error)=>setError(e.message))}}
    decisionReviewAction={<BranchNotifications presentation="button" label="View Decision"/>}
    browserRequest={browserRequest} onBrowserRequestHandled={id=>setBrowserRequest(current=>consumeProjectBrowserRequest(current,id))}
    navigate={navigate} onResourceDeleted={resourceDeleted}
    onCreate={(kind,context)=>{if(executionId||diagnostic){setError('This Chat is available for inspection.');return;}if(kind==='agent'&&context.projectId===chat.projectId&&context.conversationId===chat.id)setAgentCreate({projectId:chat.projectId,conversationId:chat.id,managerAgentId:context.managerAgentId});else if(kind==='chat')startChat();else setError('Configure the Branch trigger in Workflow.')}}/></PrimaryHeaderActionsScope></ResourceSettingsContext.Provider></ProjectBrowserContext.Provider></WorkspaceReadOnlyContext.Provider></Box>
   <Dialog open={Boolean(agentCreate&&agentCreate.conversationId===chat.id)} onClose={agentCreatePending?undefined:closeAgentCreate} fullWidth maxWidth="md"><DialogTitle>Create Or Import An Agent</DialogTitle><DialogContent>{agentCreate?.conversationId===chat.id&&<AgentCreateSurface projects={[project.data]} engines={engines} fixedProjectId={agentCreate.projectId} fixedConversationId={agentCreate.conversationId} initialManagerAgentId={agentCreate.managerAgentId} onPendingChange={pending=>{if(active.current&&currentAgentCreate.current===agentCreate)setAgentCreatePending(pending)}} onCancel={closeAgentCreate} onImportSubmitted={closeAgentCreate} onCreated={(projectId,a)=>agentCreated(projectId,a.id)} onImported={agentCreated}/>}</DialogContent></Dialog>
  </>}
 </Stack>;
}
