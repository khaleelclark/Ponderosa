import {WorkflowInspector} from './branches/WorkflowInspector';
import {WorkflowInspectorPage} from './branches/WorkflowInspectorPage';
import {scheduleOverlapSummary,scheduleTimestamp,workflowTriggerSummary} from './branches/trigger-summary';
import {WorkspaceRefreshProvider} from "./WorkspaceRefreshContext";
import {WorkspaceQueryError,WorkspaceQueryErrors} from "./WorkspaceQueryError";
import {workspaceRead} from "../workspaceAvailability";
import {PublishingEffects} from './branches/deployment-effects';
import {prefetchConversationWorkspace} from "../conversationWorkspacePrefetch";
import {downloadPackageExport} from '../api/real';
import {BranchPackageExportDialog} from './branches/BranchPackageExportDialog';
import {restoreOverlayFocus} from '../overlayFocus';
import {workingFolderOmissionNotice} from './PackageExportDisclosure';
import {useMutationNotification} from './MutationNotifications';
import {ConfirmDialog,TextInputDialog} from './ConfirmationDialogs';
import {PrimaryHeaderActionsProvider} from './PrimaryHeaderActions';
import {CompactWorkspaceHeader} from './WorkspaceFrame';
import {BranchWorkspaceHeader} from './branches/BranchWorkspaceHeader';
import {useWorkspaceFont} from "../hooks/useWorkspaceFont";
import {BranchHome} from './branches/BranchHome';
import { BranchFolders } from './branches/BranchFolders';
import { WorkspacePreferencesWriter } from '../workspacePreferencesWriter';
import { useWorkspacePreferences, useNotificationProjection } from '../hooks/queries';
import { queryKeys } from '../queryKeys';
import {normalizeResetPages,uniqueBy} from '../collections';
import {markWorkspaceResourceUsed} from '../workspaceRecency';
import { starredWorkspaceResources, toggleWorkspaceResourceStar, changedWorkspaceDirectoryKinds } from '../resourcePreferences';
import {createClientId} from '../clientId';
import {useAppViewport} from '../hooks/useAppViewport';
import {MobileNavigationProvider} from './MobileNavigationContext';
import {BranchLifecycleStatus,BranchTriggerAudit} from './branches/BranchOperations';
import {BranchRunHistory} from './branches/BranchRunHistory';
import type {ColorMode} from '../theme';
import {SettingsSidebarPanel} from './WorkspaceSidebar.chrome';
import type {BranchGlobalSettings} from './branches/BranchGlobalSettings';
import {WorkspaceConnectionNotice} from './WorkspaceConnectionNotice';
import {SidebarResourceRow} from './SidebarResourceRow';
import {branchRoutePath,branchWorkspaceRoute,branchSettingsSection,type BranchRoute} from '../branchesRouting';
import {BranchNavigation,useBranchDraftGuard,useBranchNavigationGuard,useBranchWorkflowLeaveGuard,type BranchNavigate} from './branches/BranchNavigation';
import {BranchDiagnosticReason,useBranchDiagnostic} from './branches/BranchDiagnostic';
import {BranchAttentionReason,BranchNotifications,BranchNotificationsProvider,useBranchAttention} from './branches/BranchNotifications';
import AccountTreeOutlinedIcon from '@mui/icons-material/AccountTreeOutlined';
import FileUploadOutlinedIcon from '@mui/icons-material/FileUploadOutlined';
import AddIcon from '@mui/icons-material/Add';
import {BranchPackageDialog} from './branches/BranchPackageDialog';
import {AGENT_PACKAGE_MAX_BYTES,AGENT_PACKAGE_LIMIT_LABEL,INLINE_TEXT_MAX_CODE_POINTS,normalizeCanonicalText,unicodeCodePointLength,type InstalledBranchPackage} from '@ponderosa/core';
import {BranchSettings,BranchAvailability,branchAvailabilityControl,useBranchAvailability} from './branches/BranchSettings';
import {BranchChats} from './branches/BranchChats';
import {WorkspaceConnectionProvider} from './WorkspaceConnectionContext';
import {useWorkspaceStream} from '../hooks/useWorkspaceStream';
import {useCallback,useEffect,useLayoutEffect,useRef,useState,type ComponentProps,type ReactNode} from 'react';
import {QueryObserver,replaceEqualDeep,type InfiniteData,useInfiniteQuery,useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {Accordion,AccordionSummary,AccordionDetails,Alert,Box,Button,Chip,MenuItem,Paper,Stack,SwipeableDrawer,TextField,Typography,useMediaQuery,useTheme} from '@mui/material';
import type {AssistantBranchDraftDto,AssistantBranchTestTaskDto,BranchActivationReviewDto,BranchBindings,BranchContextDto,BranchDefinition,BranchDeploymentPreviewDto,BranchDto,BranchExecutionDetailDto,BranchExecutionDto,BranchLifecycleDto,BranchVersionDto,BranchVersionSummaryDto,BranchValidationIssue,CreateBranchRequest,DeployBranchRequest,DeployBranchResponse,TriggerDefinitionDto} from '@ponderosa/core';
import {ApiRequestError} from '../api/types';
import {realApi,requestJson,requestCollectionPage} from '../api/real';
import type {WorkflowEditor,WorkflowExecutionSettings} from './branches/WorkflowEditor';
import {RecoverableLazyRoute} from './RecoverableLazyRoute';
import {emptyWorkflowHistory,moveWorkflowHistory,recordWorkflowEdit,type WorkflowDraftEdit} from './branches/workflow-history';
import type {CanvasViewState} from './branches/WorkflowCanvas';
import {isOlderExecutionObservation} from './branches/executionPresentation';
import {ExecutionPanel,type ExecutionPanelViewState} from './branches/ExecutionPanel';
import {BranchDirectoryStatus} from './branches/BranchDirectoryStatus';
import {newDefinition,bindDefinitionDirectories,branchDraftRevision,isCurrentWorkflowResponse} from './branches/model';
import {SharedSidebarPanel} from './WorkspaceSidebar.parts';
import {BranchesSidebar} from './branches/BranchesSidebar';
import {restoreWorkspaceSidebarState,serializeWorkspaceSidebarState} from '../workspaceSidebarState';
import {GlobalChatSearch,isGlobalSearchShortcut,routeForGlobalSearchSelection,type GlobalSearchSelection} from './GlobalChatSearch';
type Context=BranchContextDto;
type Draft={definition:BranchDefinition;bindings:BranchBindings;chatId:string;branchId?:string;expectedVersionId?:string;expectedDraftRevision?:number;persistedDraft?:boolean};
type DeploymentReview={draftRevision:string;input:DeployBranchRequest;result:BranchDeploymentPreviewDto};
const validateWorkflowName=(value:string)=>!value.trim()?'Enter a workflow name.':value.trim().length>240?'Use 240 characters or fewer.':undefined;
type DiscardIntent={branchId:string;selection:number;revision:string;edits:number};
type RunIntent={branchId:string;selection:number;route:BranchRoute;input:string;occurrenceKey:string;expectedVersionId:string;test?:{bindingRevisionId:string;taskId:string}};
async function readWorkflowDraft(branch:BranchDto):Promise<Draft>{
 const saved=branch.assistantDraftRevision===undefined?undefined:
  await requestJson<AssistantBranchDraftDto>(`/api/branches/${branch.id}/draft`,{cache:'no-store'});
 if(saved&&saved.revision!==branch.assistantDraftRevision)throw new Error('The workflow draft changed while loading. Retry opening it.');
 if(saved?.definition&&saved.bindings)return {branchId:branch.id,expectedVersionId:branch.versionId,chatId:branch.chatId,
  expectedDraftRevision:saved.revision,persistedDraft:true,definition:saved.definition,bindings:saved.bindings};
 const [version,bindings]=await Promise.all([branch.versionId?requestJson<BranchVersionDto>(`/api/branches/${branch.id}/versions/${branch.versionId}`,{cache:'no-store'}):Promise.resolve({definition:{...newDefinition(),name:branch.name}}),requestJson<BranchBindings>(`/api/branches/${branch.id}/configuration${branch.bindingRevisionId?'?revisionId='+encodeURIComponent(branch.bindingRevisionId):''}`,{cache:'no-store'})]);
 return {branchId:branch.id,expectedVersionId:branch.versionId,chatId:branch.chatId,definition:version.definition,bindings,...(saved?{expectedDraftRevision:saved.revision}:{})};
}
const emptyDraft=():Draft=>({definition:newDefinition(),bindings:{agents:{},directories:{}},chatId:''});
const BRANCHES_SIDEBAR_STORAGE_KEY='ponderosa.branchesSidebar.v1';
function deploymentOperationLabel(operation:BranchDeploymentPreviewDto['operations'][number],definition:BranchDefinition,previous?:BranchDefinition):string{
 if(operation.resource!=='Called Branch')return operation.ref;
 const steps=operation.kind==='detach'?previous?.steps:definition.steps;
 const labels=steps?.filter(step=>step.kind==='branch_call'&&step.branchRef===operation.ref).map(step=>step.label?.trim()||step.id)??[];
 return labels.length?labels.join(', '):operation.ref;
}
function download(value:unknown,name:string):void{const url=URL.createObjectURL(new Blob([JSON.stringify(value,null,2)],{type:'application/json'}));const link=document.createElement('a');link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
function mergeHistory(pages:BranchExecutionDetailDto[]|undefined):BranchExecutionDetailDto|undefined{
 if(!pages?.length)return undefined;const first=pages[0]!;
 const merge=<T,>(select:(p:BranchExecutionDetailDto)=>T[],id:(row:T)=>string):T[]=>{const rows=new Map<string,T>(),observations=new Map<string,BranchExecutionDetailDto>();for(const page of [...pages].reverse())for(const row of (page.execution.id===first.execution.id?select(page):[])){
  const key=id(row),previous=observations.get(key);
  if(!previous||!isOlderExecutionObservation(previous,page)){rows.set(key,row);observations.set(key,page);}
 }return [...rows.values()]};
 return {...first,liveOutputs:merge(p=>p.execution.id===first.execution.id&&p.execution.revision===first.execution.revision?p.liveOutputs??[]:[],r=>r.attemptId+':'+r.runId),steps:merge(p=>p.steps,r=>r.id),attempts:merge(p=>p.attempts,r=>r.id),gates:merge(p=>p.gates,r=>r.id),paths:merge(p=>p.paths,r=>r.id),resources:merge(p=>p.resources,r=>r.stepExecutionId),decisions:merge(p=>p.decisions??[],r=>r.id),sealedResults:merge(p=>p.sealedResults??[],r=>r.id),maps:merge(p=>p.maps??[],r=>r.id),mapItems:merge(p=>p.mapItems??[],r=>r.id)};
}
const loadBranchGlobalSettings=()=>import('./branches/BranchGlobalSettings').then(module=>({default:module.BranchGlobalSettings}));
function LazyBranchGlobalSettings(props:ComponentProps<typeof BranchGlobalSettings>):JSX.Element{
 return <RecoverableLazyRoute load={loadBranchGlobalSettings} componentProps={props}/>;
}
const loadBranchWorkflowEditor=()=>import('./branches/WorkflowEditor').then(module=>({default:module.WorkflowEditor}));
const loadBranchExecutionSettings=()=>import('./branches/WorkflowEditor').then(module=>({default:module.WorkflowExecutionSettings}));
function LazyWorkflowExecutionSettings(props:ComponentProps<typeof WorkflowExecutionSettings>):JSX.Element{
 return <RecoverableLazyRoute load={loadBranchExecutionSettings} componentProps={props}/>;
}
// Chat startup does not need the workflow canvas; keep editor state after first use.
function RetainedBranchWorkflow(props:ComponentProps<typeof WorkflowEditor>):JSX.Element|null{
 const active=props.active??true,[opened,setOpened]=useState(active);
 useEffect(()=>{if(active)setOpened(true)},[active]);
 return active||opened?<RecoverableLazyRoute load={loadBranchWorkflowEditor} componentProps={props}/>:null;
}
// Hidden Run History has layout effects and controls that Chat startup does not need.
function RetainedBranchRunHistory(props:ComponentProps<typeof BranchRunHistory>):JSX.Element|null{
 const active=props.active??true,[opened,setOpened]=useState(active);
 useEffect(()=>{if(active)setOpened(true)},[active]);
 return active||opened?<BranchRunHistory {...props}/>:null;
}
// Mount Settings on its first real selection, then preserve its local drafts.
function RetainedBranchSettings(props:ComponentProps<typeof BranchSettings>):JSX.Element|null{
 const active=props.active??true,[opened,setOpened]=useState(active);
 useEffect(()=>{if(active)setOpened(true)},[active]);
 return active||opened?<BranchSettings {...props}/>:null;
}
/** Branches has its own workflow-centered authoring and operations shell. */
type Appearance={colorMode:ColorMode;onToggleColorMode():void};
export function BranchesView(props:Appearance):JSX.Element{return <BranchNavigation>{router=><BranchesWorkspace {...router} {...props}/>}</BranchNavigation>}
function BranchesWorkspace({route:incomingRoute,navigate,leaveConfirmation,leaveConfirmationOpen,colorMode,onToggleColorMode}:Appearance&{route:BranchRoute;leaveConfirmation:ReactNode;leaveConfirmationOpen:boolean;navigate:BranchNavigate}):JSX.Element{
 const guard=useBranchNavigationGuard(),notify=useMutationNotification();
 const diagnosticId=incomingRoute.diagnosticId;
 const diagnostic=useBranchDiagnostic(diagnosticId);
 const route=diagnostic.destination??incomingRoute;
 const tab=route.tab,executionId=route.executionId??'';
 useAppViewport();
 const client=useQueryClient();
 const preferenceWriter=useRef<WorkspacePreferencesWriter>();
 if(!preferenceWriter.current)preferenceWriter.current=new WorkspacePreferencesWriter({
  read:()=>client.getQueryData(queryKeys.workspacePreferences.all),
  publish:value=>client.setQueryData(queryKeys.workspacePreferences.all,value),
  write:patch=>realApi.updateWorkspacePreferences(patch),refresh:()=>realApi.getWorkspacePreferences(),
  onSuccess:(previous,value,patch)=>{void client.invalidateQueries({queryKey:['branches']});for(const kind of changedWorkspaceDirectoryKinds(previous,value))void client.invalidateQueries({queryKey:queryKeys.workspaceDirectory.kind(kind)});if(patch.starredResourceIds!==undefined||patch.starredProjectIds!==undefined)void client.invalidateQueries({queryKey:queryKeys.workspaceResourceRecency.all});if(patch.claudeModelOptions!==undefined){void client.invalidateQueries({queryKey:queryKeys.engines.all});void client.invalidateQueries({queryKey:['engine-models']});}},
  onError:reason=>setError(`Could not save sidebar preferences: ${(reason as Error).message}`),
 });
 const connection=useWorkspaceStream({projectPreferences:value=>preferenceWriter.current!.projectCanonical(value)});
 const directoryRefreshMs=connection.status==='live'?30_000:10_000;
 const preferences=useWorkspacePreferences(preferenceWriter.current);
 useWorkspaceFont(preferences.data?.fontFamily);
 const onGlobal=(global:NonNullable<BranchRoute['global']>)=>{navigate({...route,global},false,()=>{if(!route.global)setProviderReturn(undefined);setMobileNavOpen(false)})};
 const health=useQuery({queryKey:queryKeys.health.all,queryFn:()=>realApi.getHealth(),enabled:Boolean(route.global),staleTime:60000});
 const theme=useTheme(),mobileWorkspace=useMediaQuery(theme.breakpoints.down('md'));
 const [mobileNavOpen,setMobileNavOpen]=useState(false),[globalSearchOpen,setGlobalSearchOpen]=useState(false);
 const [desktopNavigationMounted,setDesktopNavigationMounted]=useState(!mobileWorkspace),[mobileNavigationMounted,setMobileNavigationMounted]=useState(false);
 useEffect(()=>{if(!mobileWorkspace)setDesktopNavigationMounted(true)},[mobileWorkspace]);
 useEffect(()=>{if(mobileNavOpen)setMobileNavigationMounted(true)},[mobileNavOpen]);
 useLayoutEffect(()=>{if(leaveConfirmationOpen)setMobileNavOpen(false)},[leaveConfirmationOpen]);
 const sharedNavigationButton=useRef<HTMLButtonElement>(null),workflowImportInput=useRef<HTMLInputElement>(null),packageUpdateInput=useRef<HTMLInputElement>(null),packageUpdateSelection=useRef(0);
 const [sidebarPresentation,setSidebarPresentation]=useState(()=>{try{return restoreWorkspaceSidebarState(localStorage.getItem(BRANCHES_SIDEBAR_STORAGE_KEY))}catch{return restoreWorkspaceSidebarState(null)}});
 const feedback=useRef<HTMLDivElement>(null);
 const [runOpen,setRunOpen]=useState(false),[runVersion,setRunVersion]=useState<string>(),runButton=useRef<HTMLButtonElement>(null);
 const restoredInspectorFocus=useRef<HTMLElement>();
 const publicationFocus=useRef<{route:BranchRoute;versionId:BranchDto['versionId'];first:boolean}>();
 const [firstStepRequest,setFirstStepRequest]=useState({selection:0,count:0}),[providerReturn,setProviderReturn]=useState<string>();
 const [importProblem,setImportProblem]=useState<{name:string;message:string;update:boolean;owner:BranchRoute}>(),importAttempt=useRef(0);
 const [rerunVersion,setRerunVersion]=useState<string>();
 const rememberedRuns=useRef(new Map<string,string>());
 const [renameId,setRenameId]=useState<string>();
 const [fullExport,setFullExport]=useState<{branchId:string;name:string}>(),[exportPending,setExportPending]=useState(false),[exportError,setExportError]=useState<string>();
 const [openingAttempt,setOpeningAttempt]=useState(0);
 const [openingLink,setOpeningLink]=useState(()=>{const params=new URLSearchParams(window.location.search);return Boolean(params.get('branch')||params.get('execution'))});
 const creation=useRef<Partial<Record<'blank'|'approval',{name:string;idempotencyKey:string}>>>({}),actionLocks=useRef(new Set<string>()),[creating,setCreating]=useState(false);
 const [creationForm,setCreationForm]=useState<BranchRoute>(),creationOpener=useRef<HTMLElement>(),createdWorkflowFocus=useRef<string>();
 const [creationFailure,setCreationFailure]=useState<{kind:'blank'|'approval';name:string;message:string;owner:BranchRoute}>();
 const executionViewStates=useRef(new Map<string,ExecutionPanelViewState>());
 const once=<T,>(key:string,action:()=>T):T|undefined=>{if(actionLocks.current.has(key))return;actionLocks.current.add(key);return action()};
 const [invalidEdits,setAdvancedDirty]=useState(false),[agentSetupPending,setAgentSetupPending]=useState(false);
 const advancedDirty=invalidEdits||agentSetupPending;
 const agentSetupPendingRef=useRef(false),invalidEditsRef=useRef(false);
 invalidEditsRef.current=invalidEdits;
 const draftRevision=useRef(''),pendingAdvanced=useRef(false),workflowEdits=useRef(0);
 const reportPendingEdits=useCallback((pending:boolean)=>{workflowEdits.current++;invalidEditsRef.current=pending;pendingAdvanced.current=pending||agentSetupPendingRef.current;setAdvancedDirty(pending)},[]);
 const reportAgentSetupPending=useCallback((pending:boolean)=>{workflowEdits.current++;agentSetupPendingRef.current=pending;pendingAdvanced.current=pending||invalidEditsRef.current;setAgentSetupPending(pending)},[]);
 const [discardIntent,setDiscardIntent]=useState<DiscardIntent>();
 const [install,setInstall]=useState<{pkg:InstalledBranchPackage;branchId?:string}>(),[deployedUpdate,setDeployedUpdate]=useState<{branch:BranchDto;reason:'dirty'|'failed'}>();
 const [workflowReadError,setWorkflowReadError]=useState<{owner:string;error:unknown}>();
 const routeOwner=useRef(route);routeOwner.current=route;
 const selection=useRef(0),savedDraft=useRef<string>(),versionRequest=useRef(0),[draft,updateDraft]=useState<Draft>(emptyDraft),[editorKey,setEditorKey]=useState(0),[error,setError]=useState(''),[loading,setLoading]=useState(false),[search,setSearch]=useState(''),[input,setInput]=useState(''),[occurrenceKey,setOccurrenceKey]=useState(()=>createClientId());
 const [preview,setPreview]=useState<DeploymentReview>();
 const [inspectorPane,setInspectorPane]=useState<'trigger'|'step'|'json'|'variables'>();
 const [inspectorTarget,setInspectorTarget]=useState<HTMLDivElement|null>(null);
 const [disableIntent,setDisableIntent]=useState<{id:string;compact:boolean;route:BranchRoute}>();
 // The router changes identity only when it accepts a destination, including Back and Forward.
 if(disableIntent&&disableIntent.route!==incomingRoute)setDisableIntent(undefined);
 const currentDraft=useRef(draft);currentDraft.current=draft;
 const workflowLeave=useRef<{kind:'save'|'discard';branchId:string;draft:Draft;revision:string;complete(success:boolean):void;attempt?:NonNullable<typeof preview>;discard?:DiscardIntent}>();
 const finishWorkflowLeave=(success=false,intent=workflowLeave.current)=>{if(!intent||workflowLeave.current!==intent)return;workflowLeave.current=undefined;intent.complete(success&&routeOwner.current.branchId===intent.branchId&&!routeOwner.current.global&&currentDraft.current.branchId===intent.branchId&&!pendingAdvanced.current&&draftRevision.current===savedDraft.current)};
 const draftHistory=useRef(emptyWorkflowHistory()),canvasViews=useRef(new Map<string,CanvasViewState>());
 const setDraft=(value:Draft|((draft:Draft)=>Draft),record=true)=>{const before=currentDraft.current,next=typeof value==='function'?value(before):value;if(record)draftHistory.current=recordWorkflowEdit(draftHistory.current,before,next);currentDraft.current=next;draftRevision.current=branchDraftRevision(next);workflowEdits.current++;updateDraft(next)};
 draftRevision.current=branchDraftRevision(draft);pendingAdvanced.current=advancedDirty;
 const branchPages=useInfiniteQuery({queryKey:['branches',search.trim(),preferences.data?.branchSort,preferences.data?.branchOrder],initialPageParam:undefined as string|undefined,queryFn:({pageParam,signal})=>requestCollectionPage<BranchDto>('/api/branches?search='+encodeURIComponent(search.trim())+(pageParam?'&cursor='+encodeURIComponent(pageParam):''),true,signal),getNextPageParam:last=>last.hasMore?last.cursor:undefined,select:normalizeResetPages,refetchInterval:directoryRefreshMs});
 const organizedIds=[...new Set([...(preferences.data?.starredResourceIds??[]).filter(id=>id.startsWith('branch:')),...(preferences.data?.branchFolders??[]).flatMap(folder=>folder.branchIds.map(id=>`branch:${id}`))])].sort();
 const organizedKey=JSON.stringify([organizedIds,preferences.data?.branchSort,preferences.data?.branchOrder]);
 const organized=useQuery({queryKey:['branches','organized',search.trim(),organizedKey],enabled:Boolean(preferences.data&&organizedIds.length),queryFn:({signal})=>requestJson<BranchDto[]>('/api/branches?section=organized&search='+encodeURIComponent(search.trim()),{signal}),refetchInterval:directoryRefreshMs});
 const branches={...branchPages,data:branchPages.data?Array.from(new Map([...(organized.data??[]),...branchPages.data.pages.flatMap(page=>page.items)].map(branch=>[branch.id,branch])).values()):undefined};
 const branchUnread=useNotificationProjection([],[],[],Boolean(branches.data),branches.data?.map(branch=>branch.id)??[]);
 const contextList=useQuery({queryKey:['branch-chats',draft.branchId],queryFn:({signal})=>requestJson<Context[]>(`/api/branches/${draft.branchId}/chats`,{signal}),enabled:Boolean(draft.branchId),refetchInterval:directoryRefreshMs});
 const selectedContext=useQuery({queryKey:['branch-context',draft.chatId],queryFn:()=>requestJson<Context>(`/api/branches/contexts/${draft.chatId}`),enabled:Boolean(draft.chatId)});
 const setTab=(next:BranchRoute['tab'])=>{
  const owner=route.chatId?client.getQueryData<Context>(['branch-chat-owner',route.chatId]):undefined;
  const belongsHere=(chat?:Context)=>chat?.id===route.chatId&&chat?.branchId===route.branchId&&!chat?.executionId;
  const persistentChat=Boolean(route.chatId&&(contextList.data?.some(belongsHere)||belongsHere(selectedContext.data)||belongsHere(owner)));
  const clearChat=next==='chats'&&Boolean(route.executionId)&&!persistentChat;
  navigate(next==='chats'?{...route,attentionId:undefined,settingsSection:undefined,tab:next,executionId:undefined,...(clearChat?{chatId:undefined,workspace:undefined}:{})}:{...route,attentionId:undefined,settingsSection:undefined,tab:next});
 };
 const contexts={...contextList,data:[...(contextList.data??[]),...(selectedContext.data&&!contextList.data?.some(c=>c.id===selectedContext.data!.id)?[selectedContext.data]:[])]};
 const engines=useQuery({queryKey:['engines'],queryFn:()=>realApi.listEngines()});
 const agents=useQuery({queryKey:['branch-agents',draft.branchId],queryFn:({signal})=>requestCollectionPage<import('@ponderosa/core').AgentDto>(`/api/branches/${draft.branchId}/agents?limit=100`,true,signal),enabled:Boolean(draft.branchId),refetchInterval:directoryRefreshMs});
 const attention=useBranchAttention(route,navigate);
 const filterKey=route.executionFilters?.join(',')??'';
 const [historyFilter,setHistoryFilter]=useState({key:filterKey,revision:0});
 // A previously visited filter starts at page one too, including browser Back and Forward.
 const filterRevision=historyFilter.revision+Number(historyFilter.key!==filterKey);
 if(historyFilter.key!==filterKey)setHistoryFilter({key:filterKey,revision:filterRevision});
 const histories=useInfiniteQuery({
  queryKey:['branch-executions',draft.branchId,filterKey,filterRevision],
  initialPageParam:undefined as string|undefined,
  queryFn:({pageParam,signal})=>{
   const params=new URLSearchParams(pageParam?{before:pageParam}:undefined);
   for(const state of route.executionFilters??[])params.append('state',state);
   return requestJson<BranchExecutionDto[]>(`/api/branches/${draft.branchId}/executions?${params}`,{signal});
  },
  getNextPageParam:last=>last.length===100?last.at(-1)?.id:undefined,enabled:Boolean(draft.branchId),refetchInterval:3000,
 });
 const executions=uniqueBy(histories.data?.pages.flat()??[],run=>run.id);
 const detailPages=useInfiniteQuery({queryKey:['branch-execution',executionId],initialPageParam:undefined as string|undefined,queryFn:({pageParam})=>requestJson<BranchExecutionDetailDto>(`/api/branch-executions/${executionId}${pageParam?'?cursor='+encodeURIComponent(pageParam):''}`),getNextPageParam:last=>last.nextCursor,enabled:Boolean(executionId),structuralSharing:(saved,next)=>{
  const previous=(saved as InfiniteData<BranchExecutionDetailDto>|undefined)?.pages[0];
  const incoming=(next as InfiniteData<BranchExecutionDetailDto>).pages[0];
  if(previous&&incoming&&isOlderExecutionObservation(previous,incoming))return saved;
  return replaceEqualDeep(saved,next);
 },refetchInterval:query=>['completed','canceled','skipped','merged'].includes(query.state.data?.pages[0]?.execution.state??'')?false:2000});
 const [detailLoadTarget,setDetailLoadTarget]=useState(0);
 useEffect(()=>setDetailLoadTarget(0),[executionId]);
 useEffect(()=>{if(detailLoadTarget>(detailPages.data?.pages.length??0)&&detailPages.hasNextPage&&!detailPages.isFetchingNextPage&&!detailPages.isFetchNextPageError)void detailPages.fetchNextPage()},[detailLoadTarget,detailPages.data?.pages.length,detailPages.hasNextPage,detailPages.isFetchingNextPage,detailPages.isFetchNextPageError]);
 const detail={...detailPages,data:mergeHistory(detailPages.data?.pages)};
 const executionChats=useQuery({queryKey:['branch-execution-chats',draft.branchId,executionId],queryFn:()=>requestJson<Context[]>(`/api/branches/${draft.branchId}/chats?executionId=${encodeURIComponent(executionId)}`),enabled:Boolean(draft.branchId&&executionId&&tab==='executions'&&detail.data?.execution.id===executionId&&detail.data.execution.branchId===draft.branchId),refetchInterval:5000});
 const pinned=useQuery({queryKey:['branch-version',detail.data?.execution.versionId],queryFn:()=>requestJson<BranchVersionDto>(`/api/branches/${detail.data!.execution.branchId}/versions/${detail.data!.execution.versionId}`),enabled:Boolean(detail.data?.execution.versionId)});
 const [historyBranch,setHistoryBranch]=useState<string>(),[validationRequest,setValidationRequest]=useState(0);
 useEffect(()=>{setHistoryBranch(undefined);setInspectorPane(undefined);setDisableIntent(undefined);setValidationRequest(0);setProviderReturn(undefined)},[draft.branchId]);
 const versions=useInfiniteQuery({queryKey:['branch-versions',draft.branchId],initialPageParam:undefined as string|undefined,queryFn:({pageParam})=>requestJson<BranchVersionSummaryDto[]>(`/api/branches/${draft.branchId}/versions${pageParam?'?before='+encodeURIComponent(pageParam):''}`),getNextPageParam:last=>last.length===100?last.at(-1)?.id:undefined,enabled:Boolean(draft.branchId)&&historyBranch===draft.branchId});
 const selectedBranch=useQuery({queryKey:['branch',draft.branchId],queryFn:({signal})=>requestJson<BranchDto>(`/api/branches/${draft.branchId}`,{signal}),enabled:Boolean(draft.branchId),refetchInterval:directoryRefreshMs});
 const current=selectedBranch.data;
 const inactiveDraft=current?.assistantDraftRevision!==undefined&&current.enabled===false;
 const [activationOpen,setActivationOpen]=useState(false);
 const [testTaskId,setTestTaskId]=useState('');
 const [testBinding,setTestBinding]=useState<string>();
 const activationReview=useQuery({
  queryKey:['branch-activation-review',current?.id,current?.assistantDraftRevision],
  queryFn:()=>requestJson<BranchActivationReviewDto>(`/api/branches/${current!.id}/activation-review`,{cache:'no-store'}),
  enabled:activationOpen&&inactiveDraft,staleTime:0,
 });
 const testTasks=useQuery({
  queryKey:['branch-test-tasks',current?.id],
  queryFn:()=>requestJson<AssistantBranchTestTaskDto[]>(`/api/branches/${current!.id}/test-tasks`),
  enabled:Boolean(runOpen&&testBinding&&inactiveDraft),staleTime:0,
 });
 useEffect(()=>{setActivationOpen(false);setTestBinding(undefined);setTestTaskId('')},[draft.branchId]);
 const availability=useBranchAvailability(current?.id);
 const availabilityPending=availability.pending;
 const disableFeedback=disableIntent?.compact&&availability.variables?.confirmation===disableIntent?availability:undefined;
 useBranchDraftGuard(`branch-availability:${current?.id}`,Boolean(availability.isPending&&
  availability.variables?.id===route.branchId&&!route.global&&(!availability.variables?.confirmation||disableFeedback)));
 useEffect(()=>{if(current)void client.invalidateQueries({queryKey:['branch-settings',current.id]})},[current?.id,current?.versionId,client]);
 const publishedVersion=useQuery({queryKey:['branch-version',current?.versionId],queryFn:()=>requestJson<BranchVersionDto>(`/api/branches/${current!.id}/versions/${current!.versionId}`),enabled:Boolean((preview||tab==='settings')&&current?.versionId)});
 const dirty=advancedDirty||Boolean(savedDraft.current&&savedDraft.current!==draftRevision.current);
 const savedRevision=savedDraft.current?JSON.parse(savedDraft.current) as Draft:undefined;
 const currentRevision=JSON.parse(draftRevision.current) as Draft;
 const triggerDirty=Boolean(savedRevision&&
  (JSON.stringify(savedRevision.definition.trigger)!==JSON.stringify(currentRevision.definition.trigger)||
   JSON.stringify(savedRevision.bindings.triggers)!==JSON.stringify(currentRevision.bindings.triggers)));
 const trigger=useQuery({queryKey:['branch-trigger',current?.triggerId],queryFn:()=>requestJson<TriggerDefinitionDto>(`/api/branches/${current!.id}/trigger`),enabled:Boolean(current?.triggerId),refetchInterval:query=>{
  const source=query.state.data;
  const config=source?.sourceConfig;
  return tab==='workflow'&&inspectorPane==='trigger'&&current?.enabled&&source?.enabled&&config&&'scheduleKind'in config&&config.scheduleKind==='interval'
   ?Math.min(5000,config.everyMs):5000;
 }});
 const lifecycle=useQuery({queryKey:['branch-lifecycle-summary',current?.id],queryFn:()=>requestJson<BranchLifecycleDto>(`/api/branches/${current!.id}/lifecycle`),enabled:Boolean(current?.id),refetchInterval:3000});
 const changeChat=(chatId:string)=>setDraft(d=>{const chat=contexts.data?.find(c=>c.id===chatId);return {...d,chatId,bindings:{...d.bindings,agents:{},directories:Object.fromEntries(d.definition.steps.filter(s=>s.kind==='script').map(s=>[s.cwdRef,chat?.workingDirectory??''])),engines:{...d.bindings.engines,default:chat?.defaultEngine??engines.data?.[0]?.id??''}}}});
 const resetWorkflowBaseline=(next:Draft,retainEditor=false)=>{setWorkflowReadError(undefined);savedDraft.current=branchDraftRevision(next);if(!retainEditor)draftHistory.current=emptyWorkflowHistory();setDraft(next,false);pendingAdvanced.current=false;setAdvancedDirty(false);setDeployedUpdate(undefined);if(!retainEditor)setEditorKey(k=>k+1)};
 async function select(branch:BranchDto,force=false,reconcileBaseline?:string,retainEditor=false):Promise<boolean>{
  if(!force){navigate({branchId:branch.id,tab:'workflow'});return true;}
  const sequence=++selection.current;setLoading(true);setError('');
  try{const next=await readWorkflowDraft(branch);
   if(sequence!==selection.current)return false;
   if(reconcileBaseline!==undefined&&(draftRevision.current!==reconcileBaseline||pendingAdvanced.current)){setDeployedUpdate({branch,reason:'dirty'});return false;}
   if(currentDraft.current.branchId!==branch.id){setInput('');setRunOpen(false);setRerunVersion(undefined);run.reset();setOccurrenceKey(createClientId())}
   resetWorkflowBaseline(next,retainEditor);
   return true;
  }catch(e){if(sequence===selection.current){setWorkflowReadError({owner:branch.id,error:e});if(reconcileBaseline!==undefined)setDeployedUpdate({branch,reason:'failed'})}return false}finally{if(sequence===selection.current){setLoading(false);setOpeningLink(false)}}
 }
 const reloadWorkflow=async(branchId:string)=>{const revision=draftRevision.current,generation=selection.current;try{const branch=await requestJson<BranchDto>(`/api/branches/${branchId}`,{cache:'no-store'});if(routeOwner.current.branchId===branchId&&!routeOwner.current.global&&selection.current===generation&&draftRevision.current===revision&&!pendingAdvanced.current)await select(branch,true,revision)}catch(error){if(routeOwner.current.branchId===branchId&&!routeOwner.current.global&&selection.current===generation&&draftRevision.current===revision)setWorkflowReadError({owner:branchId,error})}};
  useEffect(()=>{if(loading||!current||current.id!==draft.branchId||current.versionId===draft.expectedVersionId||deployedUpdate?.reason==='failed'&&deployedUpdate.branch.id===current.id)return;if(renameId===current.id)return;if(dirty){setDeployedUpdate({branch:current,reason:'dirty'});return;}setDeployedUpdate(undefined);void select(current,true,draftRevision.current)},[current?.id,current?.versionId,draft.branchId,draft.expectedVersionId,dirty,deployedUpdate?.reason,renameId,loading]);
 useEffect(()=>{let cancelled=false,stopOwner:(()=>void)|undefined;
  if(!route.branchId&&!route.executionId){selection.current++;draftHistory.current=emptyWorkflowHistory();setDraft(emptyDraft(),false);savedDraft.current=undefined;setAdvancedDirty(false);setLoading(false);setOpeningLink(false);return;}
  const controller=new AbortController();
  const openingRead={signal:controller.signal,foreground:true};
  setOpeningLink(Boolean(route.executionId&&!draft.branchId)||route.branchId!==draft.branchId);
  void(async()=>{try{
   const executionBranchId=route.executionId?(await requestJson<BranchExecutionDetailDto>(`/api/branch-executions/${encodeURIComponent(route.executionId)}`,openingRead)).execution.branchId:undefined;
   if(cancelled)return;
   const id=executionBranchId??route.branchId!;
   if(route.branchId!==id){navigate({...route,branchId:id},true);return;}
   if(id===draft.branchId){setLoading(false);setOpeningLink(false);return;}
   setDeployedUpdate(undefined);
   // Only the existing canonical owner read may overlap Branch metadata.
   // Workspace reads still require the Branch result and all owner checks below.
   const chatId=route.tab==="chats"&&!route.global?route.chatId:undefined;
   let ownerReady:(()=>void)|undefined;
   if(chatId&&(!route.workspace||route.workspace.kind==="conversation"&&route.workspace.conversationId===chatId)){
    // Remain active across the workspace snapshot's cancel/invalidate fence.
    // Consume its signal so the generic GET coalescer cannot reuse pre-baseline HTTP.
    const observer=new QueryObserver<BranchContextDto>(client,{queryKey:["branch-chat-owner",chatId],queryFn:({signal})=>requestJson<BranchContextDto>(`/api/branches/contexts/${chatId}`,{signal,foreground:true}),retry:false});
    let generation:number|undefined,dispatch:((chat:BranchContextDto)=>void)|undefined;
    const observe=()=>{
     const result=observer.getCurrentResult();
     if(cancelled||result.isError){stopOwner?.();return;}
     if(!dispatch||generation===undefined||!result.isSuccess||result.isFetching||!result.isFetchedAfterMount&&result.isStale)return;
     const chat=result.data;
     if(selection.current!==generation||routeOwner.current!==route||chat.id!==chatId||chat.branchId!==id||(chat.executionId??undefined)!==(route.executionId??undefined)||route.workspace&&route.workspace.projectId!==chat.projectId){stopOwner?.();return;}
     stopOwner?.();dispatch(chat);
    };
    const unsubscribe=observer.subscribe(observe);
    stopOwner=()=>{unsubscribe();observer.destroy();stopOwner=undefined;};
    ownerReady=()=>{
     generation=selection.current;
     dispatch=chat=>{void Promise.all([client.prefetchQuery({queryKey:queryKeys.projects.detail(chat.projectId),queryFn:({signal})=>realApi.getProject(chat.projectId,{signal:AbortSignal.any([signal,controller.signal]),foreground:true})}),prefetchConversationWorkspace(client,chat.id,chat.projectId,realApi)]).catch(()=>{/* Existing workspace queries display their normal errors. */});};
     observe();
    };
   }
   const branch=await requestJson<BranchDto>(`/api/branches/${encodeURIComponent(id)}`,openingRead);
   if(!cancelled){
    const selected=select(branch,true);
    ownerReady?.();
    if(await selected&&!cancelled){
     if(!diagnosticId&&!route.stepExecutionId)markWorkspaceResourceUsed(client,'branch',id);
    }else stopOwner?.();
   }
  }catch(e){stopOwner?.();if(!cancelled){setLoading(false);setWorkflowReadError({owner:route.branchId??`execution:${route.executionId??''}`,error:e});setOpeningLink(false)}}})();
  return()=>{cancelled=true;controller.abort();stopOwner?.();selection.current++};
 },[route.branchId,route.executionId,openingAttempt,diagnosticId]);
 const deploymentPayload=(startedDraft:Draft):DeployBranchRequest=>{
  const {persistedDraft,...input}=startedDraft;
  return {...input,bindings:bindDefinitionDirectories(startedDraft.definition,startedDraft.bindings,contexts.data?.find(c=>c.id===startedDraft.chatId)?.workingDirectory),idempotencyKey:createClientId()};
 };
 const savedAssistantDraft=useMutation({
  mutationFn:async(started:Draft)=>({started,saved:await requestJson<AssistantBranchDraftDto>(`/api/branches/${started.branchId}/draft`,{
   method:'PUT',body:JSON.stringify(deploymentPayload(started)),
  })}),
  onSuccess:({started,saved})=>{
   const present=currentDraft.current;
   if(routeOwner.current.branchId===started.branchId&&present.branchId===started.branchId&&
    present.expectedDraftRevision===started.expectedDraftRevision){
    const next={...started,definition:saved.definition!,bindings:saved.bindings!,expectedDraftRevision:saved.revision,persistedDraft:true};
    if(present===started)resetWorkflowBaseline(next,true);
    else {
     savedDraft.current=branchDraftRevision(next);
     setDraft({...present,expectedDraftRevision:saved.revision,persistedDraft:true},false);
    }
    notify({message:'Draft saved',key:`assistant-branch-draft:${started.branchId}`});
   }
   void client.invalidateQueries({queryKey:['branch',started.branchId],exact:true});
  },
 });
 const activateDraft=useMutation({
  mutationFn:({id,review}:{id:string;review:BranchActivationReviewDto})=>requestJson<BranchDto>(`/api/branches/${id}/activate-draft`,{
   method:'POST',body:JSON.stringify({versionId:review.versionId,bindingRevisionId:review.bindingRevisionId,reviewHash:review.reviewHash}),
  }),
  onSuccess:branch=>{
   client.setQueryData(['branch',branch.id],branch);
   if(routeOwner.current.branchId===branch.id){setActivationOpen(false);resetWorkflowBaseline({...currentDraft.current,expectedDraftRevision:branch.assistantDraftRevision},true);}
   void client.invalidateQueries({queryKey:['branches']});
   void client.invalidateQueries({queryKey:['branch-trigger',branch.triggerId]});
  },
  onError:()=>{void activationReview.refetch()},
 });
 useBranchDraftGuard(`assistant-draft-mutation:${draft.branchId}`,savedAssistantDraft.isPending||activateDraft.isPending);
 const review=useMutation({mutationFn:async(startedDraft:Draft)=>{const sequence=selection.current,payload=deploymentPayload(startedDraft);return {sequence,draftRevision:branchDraftRevision(startedDraft),input:payload,result:await requestJson<BranchDeploymentPreviewDto>('/api/branches/preview',{method:'POST',body:JSON.stringify(payload)})}},onSuccess:(result,startedDraft)=>{const leaving=workflowLeave.current?.kind==='save'&&workflowLeave.current.draft===startedDraft?workflowLeave.current:undefined;if(result.sequence===selection.current&&result.draftRevision===draftRevision.current&&!pendingAdvanced.current){if(leaving)leaving.attempt=result;setPreview(result)}else if(leaving)finishWorkflowLeave(false,leaving)},onError:(_error,startedDraft)=>{if(workflowLeave.current?.draft===startedDraft)finishWorkflowLeave()},onSettled:()=>actionLocks.current.delete('review')});
 const deploy=useMutation({mutationFn:(attempt:NonNullable<typeof preview>)=>requestJson<DeployBranchResponse>('/api/branches/deploy',{method:'POST',body:JSON.stringify(attempt.input)}),onSuccess:async(branch,attempt)=>{
  const leaving=workflowLeave.current?.attempt===attempt?workflowLeave.current:undefined;let synchronized=false;
  const publicationRoute=routeOwner.current;
  const owned=publicationRoute.branchId===branch.id&&!publicationRoute.global;
  if(owned){
   restoredInspectorFocus.current=undefined;
   setPreview(undefined);
  }
  const readback=owned&&attempt.draftRevision===draftRevision.current&&!pendingAdvanced.current?select(branch,true,attempt.draftRevision,true):undefined;
  client.setQueryData<BranchDto>(['branch',branch.id],branch);
  if(owned){if(readback){synchronized=await readback;if(synchronized){
    if(!leaving)publicationFocus.current={route:publicationRoute,versionId:branch.versionId,first:!attempt.input.expectedVersionId};
    if(attempt.input.expectedVersionId||leaving)notify({message:'Workflow Saved',key:`workflow-save:${branch.id}`});
   }}else setDeployedUpdate({branch,reason:'dirty'})}
  if(leaving)finishWorkflowLeave(synchronized,leaving);
  void client.invalidateQueries({queryKey:['branches']});void client.invalidateQueries({queryKey:['branch-versions',branch.id]});void client.invalidateQueries({queryKey:['branch-trigger']});void client.invalidateQueries({queryKey:['branch',branch.id]})
 },onError:(_error,attempt)=>{if(workflowLeave.current?.attempt===attempt)finishWorkflowLeave()},onSettled:()=>actionLocks.current.delete('deploy')});
 // A returned 4xx has settled; discard still reads its possibly committed canonical baseline. Lost/5xx responses require the same idempotent publication retry.
 const publicationUnconfirmed=deploy.isError&&!(deploy.error instanceof ApiRequestError&&deploy.error.status>=400&&deploy.error.status<500)&&deploy.variables?.input.branchId===draft.branchId;
 const ownsDiscard=(intent:DiscardIntent)=>intent.branchId===routeOwner.current.branchId&&!routeOwner.current.global&&intent.selection===selection.current&&intent.revision===draftRevision.current&&intent.edits===workflowEdits.current;
 const discard=useMutation({mutationFn:async(intent:DiscardIntent)=>{
  if(!ownsDiscard(intent)||deploy.isPending||publicationUnconfirmed)throw new Error('The workflow or publication changed. Keep these edits and review again before discarding.');
  const branch=await requestJson<BranchDto>(`/api/branches/${intent.branchId}`,{cache:'no-store'}),next=await readWorkflowDraft(branch);
  const verified=await requestJson<BranchDto>(`/api/branches/${intent.branchId}`,{cache:'no-store'});
  if(branch.id!==intent.branchId||verified.id!==branch.id||verified.versionId!==branch.versionId||verified.bindingRevisionId!==branch.bindingRevisionId||verified.chatId!==branch.chatId||verified.name!==branch.name)throw new Error('The published workflow changed while loading. Your edits are retained; retry discard.');
  if(!ownsDiscard(intent))throw new Error('The workflow changed while loading. Your newer edits are retained; close this confirmation and review them.');
  return {branch:verified,next};
 },onSuccess:({branch,next},intent)=>{const leaving=workflowLeave.current?.discard===intent?workflowLeave.current:undefined;if(!ownsDiscard(intent)){if(leaving)finishWorkflowLeave(false,leaving);return;}selection.current++;resetWorkflowBaseline(next);setPreview(undefined);review.reset();setDiscardIntent(undefined);client.setQueryData(['branch',branch.id],branch);if(leaving)finishWorkflowLeave(true,leaving)},onError:(error,intent)=>{if(workflowLeave.current?.discard===intent){setError(error.message);finishWorkflowLeave()}},onSettled:()=>actionLocks.current.delete('discard')});
 const historyLocked=loading||openingLink||advancedDirty||review.isPending||deploy.isPending||discard.isPending||publicationUnconfirmed;
 const moveDraftHistory=(direction:'undo'|'redo')=>{if(editorGeneration!==selection.current||historyLocked||['review','deploy','discard'].some(key=>actionLocks.current.has(key)))return;const moved=moveWorkflowHistory(draftHistory.current,currentDraft.current,direction);if(!moved)return;draftHistory.current=moved.history;setDraft(d=>({...d,...moved.draft}),false)};
 const undoRedo={canUndo:!historyLocked&&draftHistory.current.past.length>0,canRedo:!historyLocked&&draftHistory.current.future.length>0,onUndo:()=>moveDraftHistory('undo'),onRedo:()=>moveDraftHistory('redo')};
 const discardDisabled=!dirty||loading||openingLink||review.isPending||deploy.isPending||discard.isPending||publicationUnconfirmed;
 const requestDiscard=()=>{if(discardDisabled||routeOwner.current.branchId!==draft.branchId||routeOwner.current.global)return;finishWorkflowLeave();discard.reset();setDiscardIntent({branchId:draft.branchId!,selection:selection.current,revision:draftRevision.current,edits:workflowEdits.current})};
 useEffect(()=>{if(discardIntent&&(discardIntent.branchId!==route.branchId||route.global))setDiscardIntent(undefined)},[discardIntent,route.branchId,route.global]);

 const run=useMutation({
  mutationFn:(start:RunIntent)=>requestJson<BranchExecutionDto>(`/api/branches/${start.branchId}/${start.test?'test-once':'executions'}`,{
   method:'POST',body:JSON.stringify({occurrenceKey:start.occurrenceKey,input:start.input,
    ...(start.test?{versionId:start.expectedVersionId,...start.test}:{expectedVersionId:start.expectedVersionId})})
  }),
  onSuccess:(execution,start)=>{
   if(routeOwner.current===start.route&&!routeOwner.current.global&&execution.branchId===start.branchId&&
      isCurrentWorkflowResponse(start,{branchId:currentDraft.current.branchId,selection:selection.current})){
    const accepted=navigate({branchId:start.branchId,tab:'executions',executionId:execution.id,
     ...(start.route.executionFilters?{executionFilters:start.route.executionFilters}:{})},false,()=>setRunOpen(false));
    if(accepted)setRunOpen(false);
   }
   void client.invalidateQueries({queryKey:['branch-executions',execution.branchId]});
   void client.invalidateQueries({queryKey:['branches']});
  },
  onError:(_error,start)=>{if(start.expectedVersionId)void client.invalidateQueries({queryKey:['branch',start.branchId],exact:true})},
  onSettled:()=>{actionLocks.current.delete('run')}
 });
 const runAccepted=Boolean(run.isSuccess&&run.data?.branchId===draft.branchId);
 const runUnconfirmed=Boolean(run.isError&&run.variables?.branchId===draft.branchId&&!(run.error instanceof ApiRequestError&&run.error.status>=400&&run.error.status<500));
 const runInputError=unicodeCodePointLength(normalizeCanonicalText(input))>INLINE_TEXT_MAX_CODE_POINTS?'Run Input · maximum 10,000 characters · larger input: managed artifact reference':undefined;
 const runUnavailable=!current&&selectedBranch.isPending?'Checking workflow availability…':selectedBranch.error?'Workflow availability could not be verified. Retry loading the workflow.':availabilityPending?'Workflow availability is changing.':!current?.versionId?'Publish the workflow before running it.':inactiveDraft&&(dirty||draft.persistedDraft)?'Publish the current draft before testing.':current.enabled===false&&!inactiveDraft?'Enable the workflow to run it.':lifecycle.data?.deleting?'This workflow is being deleted.':undefined;
 const needsFirstStep=!draft.definition.steps.length&&!draft.definition.controls.length;
 const requestFirstStep=()=>setFirstStepRequest(previous=>({selection:selection.current,count:previous.count+1}));
 const openRun=()=>{
  const owner=routeOwner.current;
  if(runOpen||run.isPending||actionLocks.current.has('run')||owner.global||owner.branchId!==draft.branchId||currentDraft.current.branchId!==draft.branchId)return;
  if(!runUnconfirmed&&current&&current.id===draft.branchId&&!current.versionId){
   navigate({...owner,settingsSection:undefined,tab:'workflow'},false,()=>{
    setInspectorPane(undefined);
    if(needsFirstStep)requestFirstStep();
    else reviewChanges();
   });
   return;
  }
  if(!runUnconfirmed){
   if(current?.id!==draft.branchId||!current?.versionId)return;
   if(rerunVersion||run.isSuccess||run.isError){
    run.reset();if(rerunVersion)setInput('');setRerunVersion(undefined);
   }
   setOccurrenceKey(createClientId());
   setRunVersion(current.versionId);
   setTestBinding(inactiveDraft?current.bindingRevisionId:undefined);setTestTaskId('');
  }
  setRunOpen(true);
 };
 const openRerun=(execution:BranchExecutionDto,priorInput:string)=>{
  if(runOpen||run.isPending||runUnconfirmed||routeOwner.current.global||routeOwner.current.executionId!==execution.id||
     routeOwner.current.branchId!==execution.branchId||currentDraft.current.branchId!==execution.branchId||
     current?.id!==execution.branchId||!current.versionId||inactiveDraft)return;
  run.reset();setOccurrenceKey(createClientId());setInput(priorInput);setRunVersion(current.versionId);
  setTestBinding(undefined);setRerunVersion(execution.versionId);setRunOpen(true);
 };
 const submitRun=()=>{
  if(!runOpen||run.isPending||loading||openingLink||routeOwner.current.global||routeOwner.current.branchId!==draft.branchId||
     currentDraft.current.branchId!==draft.branchId)return;
  if(runAccepted&&run.data){
   const accepted=navigate({branchId:draft.branchId,tab:'executions',executionId:run.data.id,
    ...(run.variables?.route.executionFilters?{executionFilters:run.variables.route.executionFilters}:{})},false,()=>setRunOpen(false));
   if(accepted)setRunOpen(false);
   return;
  }
  const owner={selection:selection.current,route:routeOwner.current};
  if(runUnconfirmed)return once('run',()=>run.mutateAsync({...run.variables!,...owner}));
  if(runUnavailable||runInputError||!runVersion||testBinding&&!(inactiveDraft&&testTasks.data?.some(task=>task.id===testTaskId)))return;
  const start={...owner,branchId:draft.branchId!,input,occurrenceKey,expectedVersionId:runVersion,...(testBinding?{test:{bindingRevisionId:testBinding,taskId:testTaskId}}:{})};
  return once('run',()=>run.mutateAsync(start));
 };
 const automatic=useMutation({
  mutationFn:({branchId,reviewedTrigger}:{branchId:string;reviewedTrigger:TriggerDefinitionDto})=>requestJson<TriggerDefinitionDto>(`/api/branches/${branchId}/trigger`,{method:'PATCH',body:JSON.stringify({enabled:!reviewedTrigger.enabled,reviewedTrigger})}),
  onSuccess:next=>{client.setQueryData(['branch-trigger',next.id],next)},
  onSettled:(_data,_error,{branchId,reviewedTrigger})=>Promise.all([client.invalidateQueries({queryKey:['branch-trigger',reviewedTrigger.id]}),client.invalidateQueries({queryKey:['branch',branchId],exact:true}),client.invalidateQueries({queryKey:['branches']})]),
 });
 const cancelInstallation=useMutation({mutationFn:(id:string)=>requestJson(`/api/branches/installations/${id}/cancel`,{method:'POST'}),onSuccess:()=>{void client.invalidateQueries({queryKey:['branch-lifecycle-summary']});void client.invalidateQueries({queryKey:['branches']})}});
 const importFile=async(file?:File,update=false)=>{
  if(!file)return;
  if(dirty||advancedDirty){setError('Publish or discard your current edits before importing a workflow.');return}
  const attempt=++importAttempt.current,owner=routeOwner.current,startedSelection=selection.current,startedRevision=draftRevision.current;
  const currentImport=()=>attempt===importAttempt.current&&owner===routeOwner.current&&startedSelection===selection.current&&startedRevision===draftRevision.current&&!pendingAdvanced.current;
  setImportProblem(undefined);
  try{
   if(file.size>AGENT_PACKAGE_MAX_BYTES)throw new Error(`Choose a workflow package smaller than ${AGENT_PACKAGE_LIMIT_LABEL}.`);
   if(!file.size)throw new Error('The file is empty. Choose a JSON workflow package.');
   const pkg=await requestJson<InstalledBranchPackage>('/api/branches/import-preview',{method:'POST',body:await file.text()});
   if(!currentImport())return;
   if(pkg.schema!=='ponderosa.branch-installation.v1')throw new Error('Choose a workflow package from Export Template or Export Full.');
   setInstall({pkg,...(update?{branchId:draft.branchId}:{})});
  }catch(cause){if(currentImport())setImportProblem({name:file.name,message:(cause as Error).message,update,owner})}
 };
 const versionDefinition=async(version:BranchVersionSummaryDto,restore:boolean)=>{if(restore&&dirty){setError('Publish or discard your current edits before restoring another definition.');return;}const started={branchId:version.branchId,selection:selection.current},requestId=++versionRequest.current,startedDraft=draftRevision.current;setError('');try{const full=await requestJson<BranchVersionDto>(`/api/branches/${version.branchId}/versions/${version.id}`);if(restore){if(started.selection!==selection.current||requestId!==versionRequest.current||startedDraft!==draftRevision.current||pendingAdvanced.current)return;selection.current++;setDraft(d=>({...d,definition:full.definition,bindings:bindDefinitionDirectories(full.definition,d.bindings,contexts.data?.find(c=>c.id===d.chatId)?.workingDirectory)}));setEditorKey(k=>k+1);setHistoryBranch(undefined);setTab('workflow')}else download(full.definition,'workflow-definition.json')}catch(e){if(started.selection===selection.current&&requestId===versionRequest.current)setError((e as Error).message)}};
 const exportFile=async(mode:'template'|'full'='template')=>{if(!draft.branchId)return;if(mode==='full'){setExportError(undefined);setFullExport({branchId:draft.branchId,name:draft.definition.name});return;}try{await downloadPackageExport(`/api/branches/${encodeURIComponent(draft.branchId)}/package`,{mode:'template',includeValues:false},`${draft.definition.name.replace(/[^a-z0-9_-]/gi,'_')}.ponderosa.json`)}catch(e){setError((e as Error).message)}};
 const confirmFullExport=async(fileSelections:import('@ponderosa/core').BranchExportFileSelections)=>{if(!fullExport||exportPending)return;const source=fullExport;setExportPending(true);setExportError(undefined);try{const prepared=await downloadPackageExport(`/api/branches/${encodeURIComponent(source.branchId)}/package`,{mode:'full',includeValues:true,fileSelections},`${source.name.replace(/[^a-z0-9_-]/gi,'_')}.ponderosa.json`);if(prepared?.workingFolderOmissions)notify(workingFolderOmissionNotice(prepared.workingFolderOmissions));setFullExport(undefined)}catch(e){setExportError((e as Error).message)}finally{setExportPending(false)}};

 const reviewChanges=()=>{
  if(discard.isPending)return;
  if(publicationUnconfirmed&&deploy.variables){setPreview(deploy.variables);return;}
  if(advancedDirty){setTab('workflow');return;}
  if(!current||current.id!==draft.branchId||review.isPending||deploy.isPending)return;
  if(needsFirstStep){
   if(workflowLeave.current?.draft===draft)finishWorkflowLeave();
   setTab('workflow');
   setInspectorPane(undefined);
   requestFirstStep();
   return;
  }
  setValidationRequest(value=>value+1);
  if(draft.definition.steps.some(step=>step.kind==='agent'&&'ref'in step.target&&!draft.bindings.agents[step.target.ref])){
   review.reset();deploy.reset();
   if(workflowLeave.current?.draft===draft){finishWorkflowLeave();setTab('workflow');}
   return;
  }
  once('review',()=>{review.reset();deploy.reset();review.mutate(draft)});
 };
 const publishChanges=()=>{if(!preview||discard.isPending)return;if(!(publicationUnconfirmed&&preview===deploy.variables)&&(preview.draftRevision!==draftRevision.current||pendingAdvanced.current)){setError('The draft changed. Review the current edits before publishing.');return;}once('deploy',()=>deploy.mutate(preview))};
 const saveDisabled=!current||Boolean(current.versionId&&!dirty&&!draft.persistedDraft)||advancedDirty||loading||openingLink||review.isPending||deploy.isPending||discard.isPending;
 const saveBeforeLeaving=(complete:(success:boolean)=>void)=>{
  if(saveDisabled||workflowLeave.current||routeOwner.current.branchId!==draft.branchId||routeOwner.current.global){complete(false);return;}
  workflowLeave.current={kind:'save',branchId:draft.branchId!,draft,revision:draftRevision.current,complete,...(publicationUnconfirmed?{attempt:deploy.variables}:{})};
  if(!publicationUnconfirmed)setPreview(undefined);
  reviewChanges();
 };
 const discardBeforeLeaving=(complete:(success:boolean)=>void)=>{if(discardDisabled||workflowLeave.current||routeOwner.current.branchId!==draft.branchId||routeOwner.current.global){complete(false);return;}const intent={branchId:draft.branchId!,selection:selection.current,revision:draftRevision.current,edits:workflowEdits.current};workflowLeave.current={kind:'discard',branchId:draft.branchId!,draft,revision:draftRevision.current,complete,discard:intent};discard.reset();once('discard',()=>discard.mutate(intent))};
 useBranchWorkflowLeaveGuard({
  branchId:draft.branchId,save:saveBeforeLeaving,discard:discardBeforeLeaving,
  pending:review.isPending||deploy.isPending||discard.isPending,canSave:!saveDisabled,canDiscard:!discardDisabled,
  actionHint:publicationUnconfirmed?'Confirm the previous publication before discarding edits.':agentSetupPending?'Wait for Agent creation to finish.':advancedDirty?'Apply JSON edits or correct the invalid fields before saving.':undefined,
  destinationName:next=>next.global?'Workspace settings':next.branchId
   ?branches.data?.find(branch=>branch.id===next.branchId)?.name??client.getQueryData<BranchDto>(['branch',next.branchId])?.name
   :'Workflows',
 });
 useEffect(()=>{const intent=workflowLeave.current;if(intent&&(route.branchId!==intent.branchId||route.global||intent.revision!==draftRevision.current&&draftRevision.current!==savedDraft.current||pendingAdvanced.current))finishWorkflowLeave()},[route.branchId,route.global,draft,advancedDirty]);
 useEffect(()=>()=>finishWorkflowLeave(),[]);
 const editorGeneration=selection.current;
 const requestRename=(branch:BranchDto)=>{if(loading||openingLink||creating||review.isPending||deploy.isPending)return;if(branch.id===draft.branchId&&branch.id===route.branchId){setRenameId(branch.id);return;}navigate({branchId:branch.id,tab:'workflow'},false,()=>setRenameId(branch.id))};
 useEffect(()=>{if(renameId&&(renameId!==route.branchId||route.global))setRenameId(undefined)},[renameId,route.branchId,route.global]);
 const applyRename=(name:string)=>{if(!renameId||routeOwner.current.global||renameId!==routeOwner.current.branchId||renameId!==draft.branchId||editorGeneration!==selection.current||loading||openingLink||review.isPending||deploy.isPending)return;setDraft(d=>({...d,definition:{...d.definition,name:name.trim()}}));setRenameId(undefined)};

 const branchDeleted=(branchId:string,generation:number)=>{const owner=routeOwner.current;if(owner.branchId!==branchId||owner.global||selection.current!==generation)return false;const settled=++selection.current;savedDraft.current=undefined;draftHistory.current=emptyWorkflowHistory();canvasViews.current.delete(branchId);setDraft(emptyDraft(),false);setAdvancedDirty(false);setPreview(undefined);client.removeQueries({queryKey:['branch',branchId],exact:true});requestAnimationFrame(()=>{if(routeOwner.current===owner&&selection.current===settled)navigate({tab:'workflow'},true)});return true};
 const requestNewWorkflow=(opener:HTMLElement)=>{
  creationOpener.current=opener;
  setCreationForm(routeOwner.current);
 };
 const createBranch=async(kind:'blank'|'approval'='blank',force=false,name=newDefinition().name)=>{
  if(actionLocks.current.has('create'))return;
  if(!force){guard(()=>void createBranch(kind,true,name),true);return}
  actionLocks.current.add('create');setCreating(true);setCreationFailure(undefined);setError('');
  const owner=routeOwner.current;
  const attempt=creation.current[kind]??={name,idempotencyKey:createClientId()};
  const input:CreateBranchRequest=kind==='approval'?{example:'approval',idempotencyKey:attempt.idempotencyKey}:attempt;
  try{
   const branch=await requestJson<BranchDto>('/api/branches',{method:'POST',body:JSON.stringify(input)});
   delete creation.current[kind];
   if(routeOwner.current===owner)navigate({branchId:branch.id,tab:'workflow'},false,()=>{if(kind==='blank')createdWorkflowFocus.current=branch.id});
   void client.invalidateQueries({queryKey:['branches']});
  }catch(cause){if(cause instanceof ApiRequestError&&cause.status>=400&&cause.status<500)delete creation.current[kind];if(routeOwner.current===owner)setCreationFailure({kind,name:attempt.name,message:(cause as Error).message,owner})}
  finally{actionLocks.current.delete('create');setCreating(false)}
 };

 useEffect(()=>{if(creationForm&&creationForm!==route)setCreationForm(undefined)},[creationForm,route]);
 useEffect(()=>{
  if(!loading&&!openingLink&&createdWorkflowFocus.current&&createdWorkflowFocus.current===draft.branchId&&draft.branchId===route.branchId){
   createdWorkflowFocus.current=undefined;
   const viewControl=document.getElementById('branch-workflow-tab')??document.getElementById('branch-view-picker');
   viewControl?.focus({preventScroll:true});
  }
 },[draft.branchId,route.branchId,loading,openingLink]);
 useEffect(()=>{setPreview(undefined)},[draft,advancedDirty]);
 useEffect(()=>{try{localStorage.setItem(BRANCHES_SIDEBAR_STORAGE_KEY,serializeWorkspaceSidebarState(sidebarPresentation))}catch{}},[sidebarPresentation]);
 useEffect(()=>{if(!mobileWorkspace&&mobileNavOpen)setMobileNavOpen(false)},[mobileWorkspace,mobileNavOpen]);
 useBranchDraftGuard('workflow',dirty&&!advancedDirty);
 useBranchDraftGuard('workflow-editor',advancedDirty);
 const historyExecution=executions.find(e=>e.id===executionId);
 useEffect(()=>{if(historyExecution&&detail.data?.execution.id===historyExecution.id&&detail.data.execution.revision<historyExecution.revision)void detailPages.refetch()},[historyExecution?.id,historyExecution?.revision,detail.data?.execution.revision]);
 const deniedAttentionRun=route.attentionId&&detail.error instanceof ApiRequestError&&[401,403,404,410].includes(detail.error.status);
 const detailOwned=Boolean(!deniedAttentionRun&&detail.data&&detail.data.execution.id===executionId&&detail.data.execution.branchId===draft.branchId&&route.branchId===draft.branchId);
 useEffect(()=>{
  if(detailOwned&&detail.data)rememberedRuns.current.set(detail.data.execution.branchId,detail.data.execution.id);
 },[detailOwned,detail.data]);
 const detailFresh=detailOwned&&!detail.error&&(!historyExecution||detail.data!.execution.revision>=historyExecution.revision);
 const publishingReadback=loading&&deploy.isPending&&draft.branchId===route.branchId&&!openingLink;
 const openingWorkspace=(loading||openingLink)&&!publishingReadback&&!(tab==='executions'&&detailOwned);
 const selectedExecution=detailOwned?detail.data?.execution:undefined;
 const missingAgent=Boolean(validationRequest&&draft.definition.steps.some(step=>step.kind==='agent'&&'ref'in step.target&&!draft.bindings.agents[step.target.ref]));
 const publicationIssues=review.error instanceof ApiRequestError&&review.variables&&branchDraftRevision(review.variables)===draftRevision.current?(review.error.body as {issues?:BranchValidationIssue[]})?.issues:undefined;
 const settingsActive=tab==='settings'&&!loading&&!openingLink&&deployedUpdate?.reason!=='failed';
 const executionSettingsIssue=publicationIssues?.find(issue=>issue.section==='settings'&&issue.field!=='trigger');
 const reviewFailure=review.variables&&branchDraftRevision(review.variables)===draftRevision.current&&!advancedDirty?review.error?.message:undefined;
 const actionFailure=error||cancelInstallation.error?.message;
 const workflowReadOwner=route.branchId??`execution:${route.executionId??''}`;
 const failedOpening=Boolean((error||workflowReadError?.owner===workflowReadOwner)&&!openingLink&&!loading&&(route.branchId||route.executionId)&&(!draft.branchId||route.branchId!==draft.branchId));
 const failure=actionFailure;
 useEffect(()=>{if(actionFailure){feedback.current?.scrollIntoView({block:'center',behavior:'instant'});feedback.current?.focus({preventScroll:true});}},[actionFailure]);
 const searchReturnFocus=useRef<HTMLElement>();
 const restoreSearchTrigger=()=>{const previous=searchReturnFocus.current;searchReturnFocus.current=undefined;restoreOverlayFocus(previous,'[aria-label="Open Workspace Navigation"], [aria-label="Search Workflow Chats"]')};
 const closeMobileNavigation=()=>setMobileNavOpen(false);
 const restoreMobileNavigationFocus=(drawer:HTMLElement)=>{
  const focused=document.activeElement;
  if(globalSearchOpen||creationForm||leaveConfirmationOpen||(focused!==document.body&&!drawer.contains(focused)))return;
  restoreOverlayFocus(sharedNavigationButton.current??undefined,'[aria-label="Open Workspace Navigation"]');
 };
 const openGlobalSearch=()=>{searchReturnFocus.current=document.activeElement instanceof HTMLElement?document.activeElement:undefined;setGlobalSearchOpen(true);setMobileNavOpen(false)};
 const openGlobalSearchSelection=async(selection:GlobalSearchSelection)=>{
  try{
   const conversationId='file'in selection?selection.file.conversationId:selection.chat.kind==='conversation'?selection.chat.id:(await realApi.getAgent(selection.chat.id,1)).agent.conversationId;
   const context=await requestJson<BranchContextDto>(`/api/branches/contexts/${encodeURIComponent(conversationId)}`);
   const workspace=routeForGlobalSearchSelection(selection);
   if(!('projectId'in workspace))throw new Error('The selected destination has no Chat owner.');
   navigate(branchWorkspaceRoute(context,workspace as NonNullable<BranchRoute['workspace']>));
  }catch(cause){setError(cause instanceof Error?cause.message:'The selected Branch Chat could not be opened.')}
 };
 useEffect(()=>{const keydown=(event:KeyboardEvent)=>{if(!isGlobalSearchShortcut(event))return;event.preventDefault();if(!leaveConfirmationOpen)openGlobalSearch()};window.addEventListener('keydown',keydown);return()=>window.removeEventListener('keydown',keydown)},[leaveConfirmationOpen]);
 const starWorkflow=(branch:BranchDto)=>preferenceWriter.current!.enqueue(toggleWorkspaceResourceStar(client.getQueryData(queryKeys.workspacePreferences.all)??preferences.data!,'branch',branch.id));
 const home=!route.global&&!route.branchId&&!route.executionId&&!draft.branchId&&!loading&&!openingLink;
 const [homeCreateVisible,setHomeCreateVisible]=useState(false);
 const workflowPanel=(drawer:boolean)=>preferences.data?<BranchFolders branches={branches.data??[]} preferences={preferences.data} filtering={Boolean(search.trim())}
    onRename={branch=>{if(drawer)closeMobileNavigation();requestRename(branch)}}
    onStar={starWorkflow} onViewRuns={branch=>{if(!branch.versionId)return;if(drawer)closeMobileNavigation();navigate({branchId:branch.id,tab:'executions'})}}
    onPreferences={patch=>preferenceWriter.current!.enqueue(patch)}
    renderRow={(b,openMenu)=><SidebarResourceRow onOpenMenu={openMenu} href={branchRoutePath({branchId:b.id,tab:'workflow'})} id={b.id} label={`Open Workflow ${b.name}`} title={b.name} selected={draft.branchId===b.id} emphasis={Boolean(branchUnread.data?.branches?.[b.id]?.totalCount||branchUnread.data?.branches?.[b.id]?.quietUnreadCount)} icon={<AccountTreeOutlinedIcon fontSize="small"/>} multiline status={<BranchDirectoryStatus branch={b} delayed={Boolean(branches.error||organized.error||connection.prolongedDisconnect)}/>}
      starred={starredWorkspaceResources(preferences.data!).has(`branch:${b.id}`)} onStar={()=>starWorkflow(b)}
      onOpen={()=>{if(loading||openingLink||creating||deploy.isPending)return;if(drawer)closeMobileNavigation();void select(b)}}/>}>
    {({starredRows,allRows})=><SharedSidebarPanel
      icon={<AccountTreeOutlinedIcon/>}
      title="Workflows"
      total={branchPages.hasNextPage?undefined:branches.data?.length}
      searchLabel="Find A Workflow"
      searchValue={search}
      onSearchValueChange={setSearch}
      busy={branches.isPending||branches.isFetching}
      starredRows={starredRows}
      allRows={allRows}
      sort={preferences.data?.branchSort??'last_used'}
      onSort={branchSort=>preferenceWriter.current!.enqueue({branchSort})}
      empty={!branches.isPending&&!branches.error&&!branches.data?.length?<Typography variant="body2" color="text.secondary" sx={{px:1,py:2}}>{search.trim()?'No workflows match · try another name':'Your deployed workflows will appear here.'}</Typography>:undefined}
      collectionFeedback={branches.isPending?<Typography color="text.secondary" sx={{px:1,py:2}}>Loading workflows…</Typography>:undefined}
      loadMoreLabel={branchPages.hasNextPage?'Load More Workflows':undefined}
      onLoadMore={branchPages.hasNextPage?()=>void branchPages.fetchNextPage():undefined}
      loadingMore={branchPages.isFetchingNextPage}
      topContent={<Box sx={{containerType:'inline-size',mb:1}}>
       <Stack direction="row" gap={.5} sx={{
        '& .MuiButton-root':{minWidth:0,minHeight:44,px:.75,fontSize:12,color:'text.secondary',whiteSpace:'nowrap'},
        '& .MuiButton-startIcon':{ml:0,mr:.5},'& .MuiButton-startIcon > *':{fontSize:18},
        '& .Mui-focusVisible':{outline:'2px solid',outlineColor:'primary.main',outlineOffset:-2},
        '& [data-short-label]':{display:'none'},
        '@container (max-width: 16rem)':{'& [data-short-label]':{display:'inline'},'& [data-full-label]':{display:'none'}},
       }}>
        {(drawer||!home||!homeCreateVisible)&&<Button variant="text" aria-label="New Workflow" startIcon={<AddIcon/>} disabled={creating||loading||openingLink} onClick={event=>{requestNewWorkflow(drawer?(sharedNavigationButton.current??event.currentTarget):event.currentTarget);if(drawer)closeMobileNavigation()}}>
         <span data-full-label>{creating?'Creating Workflow…':'New Workflow'}</span><span data-short-label>{creating?'Creating…':'New'}</span>
        </Button>}
        <Button variant="text" aria-label="Import Workflow" startIcon={<FileUploadOutlinedIcon/>} onClick={()=>workflowImportInput.current?.click()}>
         <span data-full-label>Import Workflow</span><span data-short-label>Import</span>
        </Button>
       </Stack>
      </Box>}
      drawer={drawer}
    />}</BranchFolders>:<Typography role="status">{preferences.error?"Workflow preferences unavailable":"Loading workflows…"}</Typography>;
 const editorAvailable=(!loading||publishingReadback)&&!openingLink&&!failedOpening&&Boolean(draft.branchId)&&!(deployedUpdate?.reason==='failed'&&deployedUpdate.branch.id===draft.branchId);
 const workflowFeedback=<>
    {creationFailure?.owner===route&&<Alert severity="error" action={<Button color="inherit" onClick={()=>void createBranch(creationFailure.kind,false,creationFailure.name)}>Retry creation</Button>}>
     {creationFailure.kind==='approval'?'Could not open the example.':'Could not create the workflow.'} {creationFailure.message}
    </Alert>}
    {deployedUpdate&&deployedUpdate.branch.id===draft.branchId&&route.branchId===draft.branchId&&<Alert severity={deployedUpdate.reason==='failed'?'warning':'info'} action={<Button onClick={()=>deployedUpdate.reason==='failed'?void reloadWorkflow(deployedUpdate.branch.id):guard(()=>void reloadWorkflow(deployedUpdate.branch.id),true)}>{deployedUpdate.reason==='failed'?'Retry Loading':'Load Deployed Version'}</Button>}>{deployedUpdate.reason==='failed'?'Changes were published, but the deployed workflow could not be loaded. Retry loading before editing.':'The deployed workflow changed while this draft has local edits. Load the deployed version when you are ready.'}</Alert>}{failure&&<Alert severity="error" ref={feedback} tabIndex={-1} sx={{overflowWrap:"anywhere"}}>{failure}</Alert>}
    {publicationUnconfirmed&&<Alert severity="warning" action={<Button onClick={reviewChanges}>Review Publication</Button>}>Publication unconfirmed · reconcile same publication before discarding edits</Alert>}
     {editorAvailable&&lifecycle.data&&(lifecycle.data.deleting||lifecycle.data.updates.length>0||lifecycle.data.pendingRemoval.length>0)&&<BranchLifecycleStatus lifecycle={lifecycle.data} canceling={cancelInstallation.isPending} onCancelUpdate={id=>cancelInstallation.mutate(id)}/>}

    {tab!=='workflow'&&reviewFailure&&<Alert severity="error" action={<Button onClick={()=>setTab('workflow')}>Open Workflow</Button>}>{reviewFailure}</Alert>}
    {editorAvailable&&tab!=='workflow'&&advancedDirty&&<Alert severity="warning" action={<Button onClick={()=>setTab('workflow')}>Open Workflow</Button>}>{agentSetupPending?'Wait for Agent creation to finish.':'Review unapplied or invalid fields before publishing.'}</Alert>}

 </>;
 const noticeHasSavedData=route.global?preferences.data!==undefined:tab==='executions'?(executionId?detailOwned:Boolean(route.branchId&&draft.branchId===route.branchId&&histories.data!==undefined)):tab==='chats'?Boolean(contexts.data?.some(context=>context.id===route.chatId&&context.branchId===route.branchId)):Boolean(route.branchId&&draft.branchId===route.branchId);
 const sidebarPanel=(drawer:boolean)=>route.global?<SettingsSidebarPanel route={{kind:'settings',section:branchSettingsSection(route.global)}} version={health.data?.version} onNavigate={next=>{if(next.kind==='settings')onGlobal(next.section??'general')}} hrefForRoute={next=>branchRoutePath({...route,global:next.kind==='settings'?next.section??'general':undefined})}/>:workflowPanel(drawer);
 const ownedInspector=Boolean(draft.branchId&&route.branchId===draft.branchId&&!route.global);
 const availabilityLocked=!current||Boolean(selectedBranch.error||lifecycle.error)||!lifecycle.data||lifecycle.data.deleting||lifecycle.data.updates.length>0;
 const availabilityAction=`availability:${current?.id}`;
 const changeAvailability=(enabled:boolean,confirmation?:NonNullable<typeof disableIntent>)=>{
  if(!current||inactiveDraft||availabilityLocked||availabilityPending||current.enabled===enabled)return;
  const id=current.id;
  return once(availabilityAction,()=>availability.mutateAsync({id,enabled,confirmation}).then(branch=>{
   const present=currentDraft.current;
   if(!enabled&&routeOwner.current.branchId===id&&present.branchId===id&&
    branch.assistantDraftRevision!==undefined&&present.expectedDraftRevision===draft.expectedDraftRevision){
    const next={...present,expectedDraftRevision:branch.assistantDraftRevision};
    if(draftRevision.current!==savedDraft.current||pendingAdvanced.current)setDraft(next,false);else resetWorkflowBaseline(next,true);
   }
   if(confirmation)setDisableIntent(active=>active===confirmation?undefined:active);
  }).catch(()=>{}).finally(()=>actionLocks.current.delete(availabilityAction)));
 };
 const availabilityControl=!inactiveDraft&&current?.versionId?branchAvailabilityControl(
  trigger.data?.id===current.triggerId&&trigger.data?{...current,triggerEnabled:trigger.data.enabled}:current,
  availability,availabilityLocked,(compact=false)=>{
   if(availabilityLocked||availabilityPending||actionLocks.current.has(availabilityAction))return;
   if(current.enabled===false)changeAvailability(true);
   else setDisableIntent({id:current.id,compact,route:incomingRoute});
  },
 ):undefined;
 const externalPane=
  discardIntent&&discardIntent.branchId===route.branchId?'discard':
  preview?'review':
  activationOpen&&inactiveDraft?'activate':
  runOpen?'run':
  disableIntent&&disableIntent.id===current?.id?'disable':
  renameId&&renameId===draft.branchId?'rename':
  historyBranch&&historyBranch===draft.branchId?'history':undefined;
 const variablesSettingsRoute={...route,tab:'settings',settingsSection:'variables'} as const;
 const localInspector=ownedInspector&&editorAvailable&&!externalPane&&Boolean(inspectorPane&&tab==='workflow');
 const activePane=ownedInspector?(externalPane??(localInspector?inspectorPane:undefined)):undefined;
 useEffect(()=>{
  const intent=publicationFocus.current;
  if(!deploy.isSuccess||!intent)return;
  publicationFocus.current=undefined;
  if(activePane||intent.route!==route||intent.versionId!==draft.expectedVersionId||draftRevision.current!==savedDraft.current)return;
  // After readback commits, promote the inspector's automatic return on first publish.
  const focused=document.activeElement;
  if(focused!==document.body&&(!intent.first||focused!==restoredInspectorFocus.current))return;
  const workflowTab=document.getElementById('branch-workflow-tab')??document.getElementById('branch-view-picker');
  const target=intent.first&&runButton.current&&!runButton.current.disabled?runButton.current:workflowTab;
  target?.focus({preventScroll:true});
 },[deploy.isSuccess,activePane,route,draft.expectedVersionId]);
 const draftTrigger=draft.definition.trigger;
 const liveOverlap=scheduleOverlapSummary(trigger.data?.sourceConfig);
 const draftOverlap=draftTrigger.kind==='schedule'?scheduleOverlapSummary(draft.bindings.triggers?.[draftTrigger.configRef]?.sourceConfig):undefined;
 const liveConfig=trigger.data?.sourceConfig;
 const onceAt=trigger.data?.sourceKind==='schedule'&&liveConfig&&'scheduleKind' in liveConfig&&liveConfig.scheduleKind==='once'?Date.parse(liveConfig.at):undefined;
 const pausedOnce=trigger.data?.enabled===false&&onceAt!==undefined;
 const onceFired=pausedOnce&&!trigger.data?.nextFireAt&&Date.parse(trigger.data?.lastFiredAt??'')===onceAt;
 const onceExpired=pausedOnce&&onceAt<=trigger.dataUpdatedAt;
 const publishedIntake=current?.versionId&&<Paper component="section" aria-label="Published trigger" variant="outlined" sx={{p:1.5}}>
  {trigger.data?<Stack spacing={1}>
   <Typography fontWeight={600}>Published · {workflowTriggerSummary(trigger.data.sourceKind,trigger.data.sourceConfig)}</Typography>
   {onceFired||onceExpired?<Typography variant="body2" role="status">
    {onceFired?'This one-time schedule already fired.':'This one-time schedule expired before it fired.'} Change the trigger below to schedule future runs.
   </Typography>:<Stack direction="row" gap={1} flexWrap="wrap" alignItems="center">
    <Typography variant="body2" role="status">{!trigger.data.enabled?'Automatic runs paused':current.enabled===false?'Automatic runs off while the workflow is disabled':'Automatic runs on'}</Typography>
    {!inactiveDraft&&<Button disabled={automatic.isPending||Boolean(trigger.error)||availabilityLocked} aria-busy={automatic.isPending||undefined} onClick={()=>{if(trigger.data)once('trigger',()=>automatic.mutateAsync({branchId:current.id,reviewedTrigger:trigger.data}).catch(()=>{}).finally(()=>actionLocks.current.delete('trigger')))}}>{automatic.isPending?'Saving…':`${trigger.data.enabled?'Pause':'Resume'} ${trigger.data.sourceKind==='schedule'?'schedule':'automatic runs'}`}</Button>}
   </Stack>}
   {automatic.error&&automatic.variables?.branchId===current.id&&<Alert severity="error">{automatic.error.message}</Alert>}
   {liveOverlap&&liveOverlap!==draftOverlap&&<Typography variant="body2" color="text.secondary">When already running · {liveOverlap}</Typography>}
   {trigger.data.enabled&&current.enabled!==false&&trigger.data.nextFireAt&&<Typography variant="body2" color="text.secondary">Next run {scheduleTimestamp(trigger.data.nextFireAt,trigger.data.sourceConfig)}</Typography>}
   {trigger.data.sourceKind==='webhook'&&<Typography variant="body2" sx={{overflowWrap:'anywhere'}}>{window.location.origin}/api/trigger-webhooks/{trigger.data.id}</Typography>}
  </Stack>:current.triggerId?<Typography role="status">{trigger.error?'Published trigger unavailable.':'Loading published trigger…'}</Typography>:<Typography fontWeight={600}>Published · Start manually</Typography>}
 </Paper>;
 const reviewedTriggerChange=preview?.result.triggerChange;
 const reviewOverlapChanged=scheduleOverlapSummary(reviewedTriggerChange?.before?.sourceConfig)!==scheduleOverlapSummary(reviewedTriggerChange?.after?.sourceConfig);
 const triggerReviewLabel=(source:NonNullable<typeof reviewedTriggerChange>['before'])=>{
  if(!source)return 'Start manually';
  const overlap=reviewOverlapChanged?scheduleOverlapSummary(source.sourceConfig):undefined;
  return `${workflowTriggerSummary(source.sourceKind,source.sourceConfig)} · Automatic runs ${source.enabled?(current?.enabled===false?'on when workflow is enabled':'on'):'paused'}${overlap?' · '+overlap:''}`;
 };
 const discardForm=<ConfirmDialog inWorkflowInspector open title={`Discard changes to “${draft.definition.name}”?`} confirmLabel="Discard Changes" pendingLabel="Discarding Changes…" pending={discard.isPending} error={discard.error?.message} onCancel={()=>setDiscardIntent(undefined)} onConfirm={()=>{if(discardIntent)once('discard',()=>discard.mutate(discardIntent))}}>Discard all unpublished workflow edits? Published work and independent settings are kept.</ConfirmDialog>;
 const noPublicationChanges=Boolean(current?.versionId)&&!draft.persistedDraft&&!reviewedTriggerChange&&preview?.result.operations.every(op=>op.kind==='unchanged');
 const reviewForm=preview&&<WorkflowInspectorPage title="Review changes" pending={deploy.isPending||discard.isPending}
  onBack={()=>{finishWorkflowLeave();setPreview(undefined)}}
  actions={<>
   <Button color="error" sx={{mr:'auto'}} disabled={discardDisabled} onClick={requestDiscard}>Discard Changes</Button>
   <Button variant="contained" disabled={deploy.isPending||discard.isPending||!publicationUnconfirmed&&(advancedDirty||noPublicationChanges)}
    onClick={publishChanges}>{deploy.isPending?'Publishing…':publicationUnconfirmed?'Retry publication':'Publish workflow'}</Button>
  </>}>
  <Stack spacing={2}>
   {error&&<Alert severity="error">{error}</Alert>}
   {deploy.error&&<Alert severity="error">{deploy.error.message}</Alert>}
   <Typography>{preview.input.definition.name}</Typography>
   {inactiveDraft&&<Alert severity="info">Publishing saves this version with automatic runs disabled.</Alert>}
   {!inactiveDraft&&preview.input.definition.trigger.kind==='manual'&&!reviewedTriggerChange&&<Typography color="text.secondary">{current?.versionId?'This workflow starts only when you choose Run once.':'Publishing makes this workflow ready to run. It starts only when you choose Run once.'}</Typography>}
   {reviewedTriggerChange&&<Alert severity="info">
    <Typography>Published · {triggerReviewLabel(reviewedTriggerChange.before)}</Typography>
    <Typography>After publishing · {triggerReviewLabel(reviewedTriggerChange.after)}</Typography>
   </Alert>}
   {preview.result.unchangedScheduleEnabled!==undefined&&<Typography variant="body2" color="text.secondary">
    {preview.result.unchangedScheduleEnabled
     ?current?.enabled===false?'Automatic runs stay off while the workflow is disabled.':'Automatic runs stay on.'
     :'Automatic runs stay paused.'}
   </Typography>}
   {preview.result.operations.filter(op=>op.kind!=='unchanged').map((op,i)=><Accordion key={i}>
    <AccordionSummary><Stack direction="row" spacing={1}>
     <Chip label={op.kind==='detach'?'Remove':op.kind==='create'?'Add':'Change'} size="small"/>
     <Typography>{op.resource} · {deploymentOperationLabel(op,preview.input.definition,publishedVersion.data?.definition)}</Typography>
    </Stack></AccordionSummary>
    <AccordionDetails>{(['before','after'] as const).map(key=>op[key]!==undefined&&<Box key={key}>
     <Typography fontWeight={600}>{key==='before'?'Before':'After'}</Typography>
     <Typography component="pre" sx={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',maxHeight:240,overflow:'auto'}}>{op[key]}</Typography>
    </Box>)}</AccordionDetails>
   </Accordion>)}
   {preview.result.operations.some(op=>op.kind==='unchanged')&&<Accordion>
    <AccordionSummary>Unchanged local bindings</AccordionSummary>
    <AccordionDetails>{preview.result.operations.filter(op=>op.kind==='unchanged').map((op,i)=><Typography key={i} sx={{overflowWrap:'anywhere'}}>
     {op.resource} · {deploymentOperationLabel(op,preview.input.definition,publishedVersion.data?.definition)}: {op.after??op.before}
    </Typography>)}</AccordionDetails>
   </Accordion>}
   {noPublicationChanges&&<Typography>No definition or binding changes.</Typography>}
   <PublishingEffects notes={preview.result.notes}/>
  </Stack>
 </WorkflowInspectorPage>;
 const runForm=<ConfirmDialog inWorkflowInspector open={runOpen} title={testBinding?'Test once':rerunVersion?'Run again with edited input':dirty&&current?.versionId?'Run Published Workflow':'Run once'} confirmLabel={runAccepted?'View Run':runUnconfirmed?'Retry Run Submission':testBinding?'Test once':rerunVersion?'Start new run':dirty&&current?.versionId?'Run Published Workflow':'Run once'} pendingLabel="Submitting…" pending={run.isPending} error={run.error?.message} confirmDisabled={!runAccepted&&!runUnconfirmed&&Boolean(runUnavailable||runInputError||testBinding&&!(inactiveDraft&&testTasks.data?.some(task=>task.id===testTaskId)))} onCancel={()=>setRunOpen(false)} onConfirm={submitRun}>
   <Stack spacing={2} sx={{pt:1}}>
    {testBinding&&<>
     <Typography variant="body2">Test the published version and bindings once. Automatic runs stay disabled. Results are tracked in the selected Assistant task.</Typography>
     {testTasks.error&&<Alert severity="error" action={<Button onClick={()=>void testTasks.refetch()}>Try again</Button>}>{testTasks.error.message}</Alert>}
     <TextField select label="Assistant task" value={testTaskId} disabled={run.isPending||runUnconfirmed||runAccepted||!testTasks.data?.length}
      onChange={event=>setTestTaskId(event.target.value)} helperText={testTasks.isPending?'Loading active tasks…':testTasks.data?.length?'Select the task that owns this test.':'Create an Assistant task to own this test.'}>
      <MenuItem value="">Choose a task</MenuItem>{testTasks.data?.map(task=><MenuItem key={task.id} value={task.id}>{task.outcome}</MenuItem>)}
     </TextField>
    </>}
    {dirty&&runVersion&&<Alert severity="info">This run uses the last published version. Your edits are still a draft.</Alert>}
    {rerunVersion&&runVersion&&rerunVersion!==runVersion&&!runAccepted&&<Alert severity="info">
     The new run will use the last published version, which differs from the canceled run’s version.
    </Alert>}
    {runUnconfirmed&&<Alert severity="warning">Submission unconfirmed · retry: same Run Input + key · no separate Run</Alert>}
    {runAccepted&&<Alert severity="success">Run accepted · unsaved settings retained · open accepted Run when ready</Alert>}
    {runUnavailable&&!runUnconfirmed&&!runAccepted&&<Alert severity="warning" action={<Button onClick={()=>{setRunOpen(false);setTab('workflow')}}>Open Workflow</Button>}>{runUnavailable}</Alert>}
    <TextField autoFocus={Boolean(rerunVersion)} label="Run Input" helperText={runInputError??'Optional. For example, enter Review the quarterly report.'} error={Boolean(runInputError)} multiline minRows={3} value={input} disabled={run.isPending||runUnconfirmed||runAccepted} onChange={event=>{if(run.isError&&!runUnconfirmed){run.reset();setOccurrenceKey(createClientId())}setInput(event.target.value)}}/>
    {runVersion&&<Box component="details" sx={{overflowWrap:'anywhere','& > summary':{cursor:'pointer',py:1}}}>
     <Typography component="summary" variant="body2">Technical Details</Typography>
     <Typography variant="body2">Published version: {runVersion}</Typography>
     {testBinding&&<Typography variant="body2">Binding revision: {testBinding}</Typography>}
     {rerunVersion&&rerunVersion!==runVersion&&<Typography variant="body2">Canceled run version: {rerunVersion}</Typography>}
    </Box>}
   </Stack>
  </ConfirmDialog>;
 const disableForm=(
  <ConfirmDialog inWorkflowInspector open title="Disable workflow?" confirmLabel="Disable workflow"
   pending={disableFeedback?.isPending} pendingLabel="Saving availability…"
   error={disableFeedback?.error?.message}
   confirmDisabled={availabilityLocked||current?.enabled===false||availabilityPending}
   onCancel={()=>setDisableIntent(active=>active===disableIntent?undefined:active)}
   onConfirm={()=>{
    if(!disableIntent||availabilityLocked||availabilityPending||actionLocks.current.has(availabilityAction))return;
    if(!disableIntent.compact){setDisableIntent(undefined);return changeAvailability(false);}
    return changeAvailability(false,disableIntent);
   }}>
   <Typography>Disabling blocks new manual and automatic runs. Runs already in progress continue.</Typography>
  </ConfirmDialog>);
 const renameForm=<TextInputDialog inWorkflowInspector key={renameId} open title="Rename Workflow" label="Workflow Name" confirmLabel="Apply To Draft" initialValue={draft.definition.name} pending={review.isPending||deploy.isPending} validate={validateWorkflowName} helperText="Review and publish to apply this name." onCancel={()=>setRenameId(undefined)} onConfirm={applyRename}/>;
 const historyForm=<WorkflowInspectorPage title="Version history" onBack={()=>setHistoryBranch(undefined)}>{error&&<Alert severity="error">{error}</Alert>}<Stack spacing={1}>
      <Typography color="text.secondary">Restore definition → draft → review → publish</Typography>
      <WorkspaceQueryError read={workspaceRead(`branch:${draft.branchId}`,"Version History",versions)}/>
      {versions.isPending?<Typography role="status">Loading version history…</Typography>:!versions.error&&!versions.data?.pages.flat().length&&<Typography color="text.secondary">No published versions yet.</Typography>}{versions.data?.pages.flat().map(version=><Paper variant="outlined" key={version.id} sx={{p:2}}><Stack spacing={1}>
       <Stack direction="row" alignItems="center" gap={1} flexWrap="wrap">
        <Typography component="time" dateTime={version.createdAt} sx={{flexShrink:0}}>{new Date(version.createdAt).toLocaleString()}</Typography>
        {version.id===current?.versionId&&<Chip size="small" label="Deployed"/>}
       </Stack>
       <Stack direction="row" gap={.5} flexWrap="wrap">
        <Button onClick={()=>void versionDefinition(version,false)}>Download Definition</Button>
        <Button onClick={()=>void versionDefinition(version,true)}>Use As Draft</Button>
       </Stack>
      </Stack></Paper>)}{versions.hasNextPage&&<Button onClick={()=>void versions.fetchNextPage()}>Load Older Versions</Button>}</Stack></WorkflowInspectorPage>;
 const consent=activationReview.data;
 const matchingConsent=consent&&consent.versionId===current?.versionId&&consent.bindingRevisionId===current?.bindingRevisionId;
 const activationForm=<ConfirmDialog inWorkflowInspector open title="Review workflow activation" confirmLabel="Enable" pendingLabel="Enabling…"
  pending={activateDraft.isPending} error={activateDraft.error?.message} confirmDisabled={!current||!matchingConsent||activationReview.isFetching||Boolean(activationReview.error)||dirty}
  onCancel={()=>setActivationOpen(false)} onConfirm={()=>{if(current&&matchingConsent)activateDraft.mutate({id:current.id,review:consent})}}>
  {activationReview.isPending?<Typography role="status">Reading current workflow and access…</Typography>:
   activationReview.error?<Alert severity="error" action={<Button onClick={()=>void activationReview.refetch()}>Try again</Button>}>{activationReview.error.message}</Alert>:
   matchingConsent&&<Stack spacing={1} sx={{overflowWrap:'anywhere',pt:1}}>
    <Typography>{workflowTriggerSummary(consent.sourceKind,consent.sourceConfig)} · {consent.automatic?'Automatic runs on after Enable':'Manual runs only'}</Typography>
    {consent.sourceConfig&&'startsAt' in consent.sourceConfig&&<Typography>Starts {scheduleTimestamp(consent.sourceConfig.startsAt,consent.sourceConfig)}</Typography>}
    {consent.sourceConfig&&'include' in consent.sourceConfig&&<Typography>Watch {consent.sourceConfig.include.join(', ')}{consent.sourceConfig.exclude.length?` · Exclude ${consent.sourceConfig.exclude.join(', ')}`:''}</Typography>}
    <Typography>Allowed actions · {consent.actions.join(', ')||'Workflow controls'}</Typography>
    <Typography>Grants · {consent.grants.join(' · ')||'No additional bindings'}</Typography>
    {consent.restrictions.length>0&&<Typography>Restricted · {consent.restrictions.join(', ')}</Typography>}
    <Typography>Results · {consent.results.join(' · ')}</Typography>
    <Typography variant="caption">Version {consent.versionId} · Binding {consent.bindingRevisionId}</Typography>
   </Stack>}
 </ConfirmDialog>;
 const inspectorContent=activePane&&externalPane?{discard:discardForm,review:reviewForm,run:runForm,activate:activationForm,disable:disableForm,rename:renameForm,history:historyForm,delete:null}[externalPane]:null;
 return <WorkspaceRefreshProvider connection={connection}><WorkspaceConnectionProvider value={connection}><BranchNotificationsProvider route={route} navigate={navigate} onDestination={closeMobileNavigation}><Box sx={{height:'var(--ponderosa-app-viewport-block-size, 100dvh)',minHeight:0}}><PrimaryHeaderActionsProvider onOpenProviderSettings={()=>onGlobal('providers')} workspaceStatus={<WorkspaceConnectionNotice connection={connection} hasSavedData={noticeHasSavedData}/>}><MobileNavigationProvider buttonRef={sharedNavigationButton} desktopVisible={sidebarPresentation.collapsed} onOpen={()=>mobileWorkspace?setMobileNavOpen(true):setSidebarPresentation(state=>({...state,collapsed:false}))}><Box sx={{height:'100%',display:'grid',gridTemplateColumns:{xs:'minmax(0,1fr)',md:'auto minmax(0,1fr)'},overflow:'hidden',bgcolor:'background.default'}}>
  <Box sx={{display:{xs:'none',md:'block'},height:'100%',minHeight:0}}>{(!mobileWorkspace||desktopNavigationMounted)&&<BranchesSidebar profile={preferences.data?.profile} onGlobal={onGlobal} onHome={()=>navigate({tab:'workflow'})} onSearch={openGlobalSearch} panel={sidebarPanel(false)} notifications={!mobileWorkspace?<BranchNotifications/>:undefined} collapsed={sidebarPresentation.collapsed} width={sidebarPresentation.width} onCollapsedChange={collapsed=>{setSidebarPresentation(state=>({...state,collapsed}));if(collapsed)requestAnimationFrame(()=>sharedNavigationButton.current?.focus())}} onWidthChange={width=>setSidebarPresentation(state=>({...state,width}))}/>}</Box>
  <input ref={workflowImportInput} hidden type="file" accept=".json,application/json" onChange={e=>{if(mobileNavOpen)closeMobileNavigation();void importFile(e.target.files?.[0]);e.target.value=''}}/>
  <Box component="a" href="#main-content" sx={{position:'absolute',left:8,top:-80,zIndex:1500,p:1,bgcolor:'background.paper','&:focus':{top:8}}}>Skip to main content</Box>
  <Box component="main" id="main-content" tabIndex={-1} sx={{position:'relative',minWidth:0,minHeight:0,display:'flex',flexDirection:'column',overflow:'hidden',...(dirty&&!route.global&&route.branchId===draft.branchId?{'&::after':{content:'""',position:'absolute',inset:0,border:'1px solid',borderColor:'warning.main',pointerEvents:'none',zIndex:1}}:{})}}>
   {!diagnosticId&&!route.global&&draft.branchId&&route.branchId===draft.branchId&&!openingWorkspace&&<BranchWorkspaceHeader name={draft.definition.name} tab={route.tab} published={Boolean(current?.versionId)} dirty={dirty} runCounts={lifecycle.data?.runCounts} executionsUnavailable={Boolean(selectedBranch.error||lifecycle.error)} onRun={!inactiveDraft&&current&&(current.versionId||runUnconfirmed||!needsFirstStep||tab!=='workflow')?openRun:undefined} runButton={runButton} onReview={!inactiveDraft&&current?.versionId&&dirty?reviewChanges:undefined} reviewDisabled={saveDisabled} reviewPending={review.isPending||deploy.isPending||discard.isPending} runLabel={current?.versionId&&(inactiveDraft||runUnconfirmed&&run.variables?.test)?'Test once':current?.versionId&&dirty?'Run published version':current?.versionId||runUnconfirmed?'Run once':needsFirstStep?'Add your first step':'Publish to run'} runDisabled={runUnconfirmed?false:current?.versionId?Boolean(runUnavailable):!needsFirstStep&&saveDisabled} runPending={run.isPending} availability={availabilityControl?<BranchAvailability control={availabilityControl}/>:!inactiveDraft&&current&&!current.versionId&&<Typography variant="caption" color="text.secondary">Unpublished</Typography>} availabilityToggle={availabilityControl&&{label:'Workflow enabled',...availabilityControl,onToggle:()=>availabilityControl.onToggle(true)}} onTab={setTab} discardDisabled={discardDisabled} onDiscard={requestDiscard} onRename={()=>current&&requestRename(current)} onHistory={()=>setHistoryBranch(draft.branchId)} onVariables={()=>{setTab('workflow');setInspectorPane('variables')}} onEditJson={()=>{setTab('workflow');setInspectorPane('json')}} onExport={exportFile} onUpdate={()=>{packageUpdateSelection.current=selection.current;packageUpdateInput.current?.click()}}/>}
   {inactiveDraft&&!diagnosticId&&!route.global&&route.branchId===current.id&&!openingWorkspace&&<Stack direction="row" gap={.5} useFlexGap flexWrap="wrap" alignItems="center" sx={{px:1.5,py:.5,borderBottom:1,borderColor:"divider",flexShrink:0}}>
    <Chip size="small" label={current.versionId&&!draft.persistedDraft&&!dirty?'Published · inactive':'Draft'}/>
    {tab==='workflow'&&dirty&&<Button size="small" disabled={advancedDirty||savedAssistantDraft.isPending||review.isPending||deploy.isPending||discard.isPending||loading}
     onClick={()=>savedAssistantDraft.mutate(draft)}>Save draft</Button>}
    {tab==='workflow'&&(!current.versionId||draft.persistedDraft||dirty)&&<Button size="small" disabled={saveDisabled||savedAssistantDraft.isPending} onClick={reviewChanges}>Review and publish</Button>}
    {current.versionId&&<Button ref={runButton} size="small" disabled={run.isPending||!runUnconfirmed&&Boolean(runUnavailable)} onClick={openRun}>Test once</Button>}
    {current.versionId&&!draft.persistedDraft&&!dirty&&<Button size="small" disabled={availabilityLocked} onClick={()=>{activateDraft.reset();setActivationOpen(true)}}>Enable</Button>}
   </Stack>}
   {!route.global&&!home&&(openingWorkspace||failedOpening||!draft.branchId||route.branchId!==draft.branchId)&&<CompactWorkspaceHeader icon={<AccountTreeOutlinedIcon/>} title={failedOpening?'Workflow Unavailable':'Opening Workflow…'}/>}
   {diagnosticId&&<BranchDiagnosticReason id={diagnosticId} diagnostic={diagnostic} onClose={()=>navigate({tab:'workflow'})}/>}
   {route.attentionId&&!route.global&&<BranchAttentionReason attention={attention} navigate={navigate}/>}
   <input ref={packageUpdateInput} hidden type="file" accept=".json,application/json" onChange={e=>{if(packageUpdateSelection.current===selection.current)void importFile(e.target.files?.[0],true);e.target.value=''}}/>
   <WorkspaceQueryErrors reportOnly={Boolean(route.global&&!preferences.data)} reads={[workspaceRead("workspace","Preferences",preferences),workspaceRead("workspace","Engines",engines),workspaceRead("branches","Workflows",branches),workspaceRead("branches","Organized Workflows",organized),workspaceRead(`branch:${draft.branchId}`,"Chats",contextList),workspaceRead(`branch:${draft.branchId}`,"Agents",agents),workspaceRead(`branch:${draft.branchId}`,"Workflow",selectedBranch),workspaceRead(`branch:${draft.branchId}`,"Trigger",trigger),workspaceRead(`branch:${draft.branchId}`,"Lifecycle",lifecycle),workspaceRead("branches","Unread Status",branchUnread),workspaceRead(`execution:${executionId}`,"Execution",detailPages),{...workspaceRead(`branch:${draft.branchId}`,"Published Variables",publishedVersion),active:tab==='settings'}]}/>
   <WorkspaceQueryError initial={failedOpening} read={{owner:`workflow:${workflowReadOwner}`,resource:"Workflow",error:workflowReadError&&workflowReadError.owner===workflowReadOwner?workflowReadError.error:undefined,hasData:Boolean(route.branchId&&draft.branchId===route.branchId),success:Boolean(route.branchId&&draft.branchId===route.branchId&&!workflowReadError),retry:()=>{if(failedOpening){setOpeningLink(true);setOpeningAttempt(value=>value+1);return;}return reloadWorkflow(route.branchId!)}}}/>


   <WorkflowInspector open={Boolean(activePane)} pane={activePane} mobile={mobileWorkspace} focusOwner={incomingRoute} restoredFocus={restoredInspectorFocus} fallbackFocus={()=>document.getElementById(`branch-${tab}-tab`)??document.getElementById('branch-view-picker')}
    content={<><Box ref={setInspectorTarget} hidden={!localInspector} sx={{height:'100%',minHeight:0}}/>{externalPane&&<Box key={externalPane} sx={{height:'100%',minHeight:0}}>{inspectorContent}</Box>}</>}>
   {route.global&&(preferences.data?<LazyBranchGlobalSettings view={route.global} preferences={preferences.data} engines={engines.data??[]} colorMode={colorMode} onToggleColorMode={onToggleColorMode} onClose={()=>navigate({...route,global:undefined})} returnToStep={Boolean(providerReturn&&providerReturn===draft.branchId)}/>:preferences.error?<WorkspaceQueryError initial read={workspaceRead("workspace","Preferences",preferences,false)}/>:<Typography role="status">Loading settings…</Typography>)}
   {(!route.global||Boolean(providerReturn&&providerReturn===draft.branchId))&&<Stack hidden={Boolean(route.global)} spacing={home||tab==='workflow'||tab==='executions'?0:{xs:1.5,md:2}} sx={{display:route.global?'none':undefined,p:home||tab==='workflow'||tab==='executions'?0:tab==='chats'?1:{xs:1.5,sm:2,md:3},flex:1,minWidth:0,minHeight:0,overflowY:home||tab==='workflow'||tab==='chats'||tab==='executions'?'hidden':'auto',overflowX:'hidden'}}>
    {savedAssistantDraft.error&&savedAssistantDraft.variables?.branchId===draft.branchId&&<Alert severity="error" onClose={()=>savedAssistantDraft.reset()}>{savedAssistantDraft.error.message}</Alert>}
    {importProblem?.owner===route&&<Alert severity="error" onClose={()=>setImportProblem(undefined)} sx={{flexShrink:0}}>
     <Typography sx={{overflowWrap:'anywhere'}}>Workflow file · {importProblem.name}</Typography>
     <Typography>{importProblem.message}</Typography>
     <Button color="inherit" onClick={()=>{if(importProblem.update){packageUpdateSelection.current=selection.current;packageUpdateInput.current?.click()}else workflowImportInput.current?.click()}}>Choose another file</Button>
    </Alert>}
    {tab==='workflow'?<Box data-workflow-feedback sx={{maxHeight:'40%',flexShrink:0,overflowY:'auto','&:empty':{display:'none'},'& > * + *':{mt:1.5}}}>{workflowFeedback}</Box>:workflowFeedback}
    {(route.attentionId&&!attention.target||diagnosticId&&!diagnostic.destination)?null:openingWorkspace?<Typography role="status">Opening workflow…</Typography>:failedOpening?<Typography role="status">Workflow unavailable · retry loading</Typography>:deployedUpdate?.reason==='failed'&&deployedUpdate.branch.id===draft.branchId&&!(tab==='executions'&&detailOwned)?<Typography role="status">The published workflow is waiting to be loaded.</Typography>:!draft.branchId?<BranchHome engines={engines.data??[]} enginesLoaded={Boolean(engines.data)} enginesError={engines.error?.message} onRetryEngines={()=>void engines.refetch()} onNavigate={navigate} onCreate={requestNewWorkflow} onCreateVisibility={setHomeCreateVisible} onExample={()=>void createBranch('approval')} onImport={()=>workflowImportInput.current?.click()} creating={creating}/>:<>
     <Box role="tabpanel" id="branch-workflow-panel" aria-label="Workflow" hidden={tab!=='workflow'} sx={{display:tab==='workflow'?'flex':'none',flex:1,minHeight:0,minWidth:0}}><RetainedBranchWorkflow editing={dirty} saveControl={<Stack spacing={.5} sx={{alignItems:'flex-end',maxWidth:'min(340px, 100%)'}}>
      <Button variant="contained" disabled={saveDisabled} aria-busy={review.isPending||deploy.isPending||discard.isPending||undefined} onClick={reviewChanges}>Review changes</Button>
      {(reviewFailure||missingAgent||advancedDirty)&&<Typography role="alert" variant="caption" color="error.main" sx={{textAlign:'right'}}>{agentSetupPending?'Wait for Agent creation to finish.':reviewFailure??(missingAgent?'Assign an Agent to each Agent step before publishing.':'Apply JSON edits or correct the invalid fields before review.')}</Typography>}
     </Stack>} canvasViews={canvasViews.current} undoRedo={undoRedo} onDraft={(edit:WorkflowDraftEdit)=>{if(editorGeneration===selection.current)setDraft(d=>{const definition=edit.definition??d.definition,bindings=edit.bindings??d.bindings;return {...d,definition,bindings:edit.definition?bindDefinitionDirectories(definition,bindings,contexts.data?.find(c=>c.id===d.chatId)?.workingDirectory):bindings}})}} branchId={draft.branchId??''} onSettingsIssue={field=>{if(field==='trigger')setInspectorPane('trigger');else setTab('settings')}} validationIssues={publicationIssues} active={tab==='workflow'&&!route.global&&editorAvailable} onInvalidStep={()=>setTab('workflow')} firstStepRequest={firstStepRequest.selection===editorGeneration?firstStepRequest.count:0} variablesSettingsHref={branchRoutePath(variablesSettingsRoute)} onVariablesSettings={()=>navigate(variablesSettingsRoute)} onProviderSetup={()=>navigate({...route,global:'providers'},false,()=>setProviderReturn(draft.branchId))} inspectorPane={inspectorPane} onInspectorPane={setInspectorPane} inspectorTarget={inspectorTarget} inspectorActive={localInspector} validationRequest={validationRequest} triggerDirty={triggerDirty} intake={publishedIntake} onPendingEdits={reportPendingEdits} onAgentSetupPending={reportAgentSetupPending} key={editorKey} definition={draft.definition} bindings={draft.bindings} chatId={draft.chatId} contexts={contexts.data??[]} agents={agents.data?.items??[]} engines={engines.data??[]} existing={Boolean(draft.branchId)} onDefinition={definition=>{if(editorGeneration===selection.current)setDraft(d=>({...d,definition,bindings:bindDefinitionDirectories(definition,d.bindings,contexts.data?.find(c=>c.id===d.chatId)?.workingDirectory)}))}} onBindings={bindings=>{if(editorGeneration===selection.current)setDraft(d=>({...d,bindings}))}} onChat={changeChat}/></Box>
     <Box role="tabpanel" id="branch-executions-panel" aria-label="Executions" hidden={tab!=='executions'} sx={{display:tab==='executions'?'flex':'none',flex:1,minHeight:0,minWidth:0}}>
      <RetainedBranchRunHistory key={draft.branchId} active={tab==='executions'&&!route.global&&!loading&&!openingLink&&route.branchId===draft.branchId} runs={executions} rememberedId={rememberedRuns.current.get(draft.branchId)} selectedId={executionId} selectedRun={selectedExecution} filters={route.executionFilters} onFilter={value=>navigate({...route,executionFilters:value.length?value:undefined})} onSelect={(id,replace)=>navigate({...route,tab:'executions',executionId:id,stepExecutionId:undefined,attentionId:undefined,chatId:undefined,workspace:undefined},replace)} read={workspaceRead(`branch:${draft.branchId}`,"Executions",histories)} loading={histories.isPending} error={histories.error} onRetry={()=>void histories.refetch()} hasMore={histories.hasNextPage} loadingMore={histories.isFetchingNextPage} onMore={()=>void histories.fetchNextPage()} triggerEvents={(open,onClose,onViewRun,onExited)=>draft.branchId&&<BranchTriggerAudit open={open} onClose={onClose} onExited={onExited} branchId={draft.branchId} hasAutomaticTrigger={current?.id===draft.branchId&&current?.versionId?Boolean(current.triggerId):undefined} onViewRun={onViewRun} diagnostics={lifecycle.data?.sourceDiagnostics}/>}>
       <Stack spacing={2}>
        <WorkspaceQueryError initial={!detailOwned} read={workspaceRead(`execution:${executionId}`,"Run",detail,detailOwned)}/>{!detail.error&&executionId&&!detailOwned?<Typography role="status">Loading this Run…</Typography>:null}
        {tab==='executions'&&detailOwned&&detail.data&&<>
         <ExecutionPanel key={detail.data.execution.id+':'+(route.stepExecutionId??'')} linkedStepId={route.stepExecutionId} fromRadarResearch={route.fromRadarResearch} authorityFresh={detailFresh&&!attention.query.isError} attentionGate={attention.target?.kind==='run'&&attention.query.data?.state==='open'&&attention.target.gateId?{id:attention.target.gateId,revision:attention.target.gateRevision!}:undefined} onRerun={openRerun} rerunDisabled={runUnconfirmed||run.isPending} viewStates={executionViewStates.current} detail={detail.data} definition={pinned.data&&pinned.data.id===detail.data.execution.versionId&&pinned.data.branchId===detail.data.execution.branchId?pinned.data.definition:undefined} executedVersion={pinned.data} executedVersionPending={pinned.isPending} onBudgetSettings={branchId=>navigate({branchId:branchId??draft.branchId,tab:'settings',settingsSection:'execution-controls'})} runLinks={<>
          {executionChats.data?.length?<Button sx={{alignSelf:'start'}} onClick={()=>navigate({...route,tab:'chats',attentionId:undefined,chatId:undefined,workspace:undefined})}>Open {executionChats.data.length} Temporary {executionChats.data.length===1?'Chat':'Chats'}</Button>:null}
          {executionChats.error&&<WorkspaceQueryError read={workspaceRead(`execution:${executionId}`,"Temporary Chats",executionChats)}/>}
         </>} onMoreResults={detailPages.hasNextPage?()=>void detailPages.fetchNextPage():undefined} loadingMoreResults={detailPages.isFetchingNextPage} evidenceControls={<>
          <WorkspaceQueryError read={workspaceRead(`execution:${executionId}`,"Run Graph",pinned)}/>{pinned.isPending?<Typography role="status">Loading the published Run Graph…</Typography>:null}
          {detailPages.isFetchNextPageError?<Alert severity="warning" action={<Button disabled={detailPages.isFetchingNextPage} onClick={()=>{setDetailLoadTarget(0);void detailPages.fetchNextPage()}}>Retry Older Details</Button>}>Older evidence could not be loaded.</Alert>
          :detailPages.hasNextPage&&<Alert severity="info" action={<Stack direction="row" useFlexGap flexWrap="wrap"><Button color="inherit" variant="text" onClick={()=>void detailPages.fetchNextPage()} disabled={detailPages.isFetchingNextPage||detailLoadTarget>(detailPages.data?.pages.length??0)}>Load Older Details</Button><Button onClick={()=>setDetailLoadTarget((detailPages.data?.pages.length??0)+10)} disabled={detailPages.isFetchingNextPage||detailLoadTarget>(detailPages.data?.pages.length??0)}>Load Next 10 Pages</Button></Stack>}>Search and filters cover loaded evidence.</Alert>}
         </>}/>

        </>}
       </Stack>
      </RetainedBranchRunHistory>
     </Box>
     <Box role="tabpanel" id="branch-chats-panel" aria-label="Chats" hidden={tab!=='chats'} sx={{display:tab==='chats'?'flex':'none',flex:1,minHeight:0}}>{tab==='chats'&&draft.branchId&&<BranchChats key={draft.branchId} diagnostic={Boolean(diagnosticId)} branchId={draft.branchId} engines={engines.data??[]} enginesLoaded={Boolean(engines.data)} executionId={route.executionId} branchRoute={route} onNavigate={navigate}/>}</Box>

    </>}
    {current&&route.branchId===draft.branchId&&current.id===draft.branchId&&<Box role="tabpanel" id="branch-settings-panel" aria-label="Settings" hidden={tab!=='settings'||loading||openingLink||deployedUpdate?.reason==='failed'}><RetainedBranchSettings executionSettingsError={executionSettingsIssue?.message} executionSettings={<LazyWorkflowExecutionSettings validationIssue={settingsActive?executionSettingsIssue:undefined} definition={draft.definition} bindings={draft.bindings} agents={agents.data?.items??[]} contexts={contexts.data??[]} onDefinition={definition=>{if(editorGeneration===selection.current)setDraft(d=>({...d,definition}))}} onBindings={bindings=>{if(editorGeneration===selection.current)setDraft(d=>({...d,bindings}))}}/>} key={current.id} branch={current} definition={!publishedVersion.error&&publishedVersion.data&&publishedVersion.data.id===current.versionId&&publishedVersion.data.branchId===current.id?publishedVersion.data.definition:undefined} active={settingsActive} focusVariables={route.settingsSection==='variables'} focusExecutionControls={route.settingsSection==='execution-controls'} variablesFeedback={current.versionId&&(publishedVersion.error?<WorkspaceQueryError active={tab==='settings'} read={workspaceRead(`branch:${draft.branchId}`,"Published Variables",publishedVersion)}/>:publishedVersion.isPending?<Typography role="status">Loading published variables…</Typography>:undefined)} onDeleted={()=>branchDeleted(current.id,editorGeneration)}/></Box>}
   </Stack>}
   </WorkflowInspector>
  </Box>
  {(mobileWorkspace||mobileNavigationMounted)&&<SwipeableDrawer open={mobileWorkspace&&mobileNavOpen&&!leaveConfirmationOpen} onOpen={()=>{if(mobileWorkspace&&!leaveConfirmationOpen)setMobileNavOpen(true)}} onClose={closeMobileNavigation} ModalProps={{disableRestoreFocus:true}} SlideProps={{onExited:restoreMobileNavigationFocus}} disableDiscovery disableSwipeToOpen={!mobileWorkspace} swipeAreaWidth={24} SwipeAreaProps={{style:{touchAction:'pan-y'},onTouchStart:()=>{if(mobileWorkspace)setMobileNavigationMounted(true)}}} hysteresis={0.25} PaperProps={{sx:{width:'auto',maxWidth:'100vw',height:'100dvh',overflow:'hidden'}}}>{(mobileNavOpen||mobileNavigationMounted)&&<BranchesSidebar profile={preferences.data?.profile} onGlobal={onGlobal} onHome={()=>{navigate({tab:'workflow'},false,closeMobileNavigation)}} onSearch={openGlobalSearch} notifications={<BranchNotifications/>} drawer panel={sidebarPanel(true)} onDismiss={closeMobileNavigation}/>}</SwipeableDrawer>}
  <TextInputDialog open={Boolean(creationForm&&creationForm===route)} title="New Workflow" label="Workflow Name" confirmLabel="Create" focusConfirm={false} disableRestoreFocus
   initialValue={creation.current.blank?.name??newDefinition().name}
   validate={value=>validateWorkflowName(value)??(creation.current.blank&&value.trim()!==creation.current.blank.name?'Retry the previous creation before choosing another name.':undefined)}
   onCancel={()=>setCreationForm(undefined)}
   onExited={()=>{
    const opener=creationOpener.current;
    creationOpener.current=undefined;
    // The dialog can still hold focus until the exit transition unmounts it.
    requestAnimationFrame(()=>{
     if(!leaveConfirmationOpen&&document.activeElement===document.body)restoreOverlayFocus(opener);
    });
   }}
   onConfirm={name=>{setCreationForm(undefined);void createBranch('blank',false,name.trim())}}/>
  <GlobalChatSearch open={globalSearchOpen} onClose={()=>setGlobalSearchOpen(false)} onExited={restoreSearchTrigger} onSelect={selection=>void openGlobalSearchSelection(selection)}/>
  {fullExport&&<BranchPackageExportDialog key={fullExport.branchId} source={fullExport} pending={exportPending} error={exportError} onCancel={()=>setFullExport(undefined)} onConfirm={confirmFullExport}/>}
  {install&&<BranchPackageDialog pkg={install.pkg} branchId={install.branchId} branches={branches.data??[]} engines={engines.data??[]} onClose={()=>setInstall(undefined)} onInstalled={branch=>{if(branch.id!==route.branchId){const accepted=navigate({branchId:branch.id,tab:'workflow'});if(accepted)setInstall(undefined);return accepted}return guard(()=>{setInstall(undefined);void reloadWorkflow(branch.id)},true)}}/>}

  {leaveConfirmation}
 </Box></MobileNavigationProvider></PrimaryHeaderActionsProvider></Box></BranchNotificationsProvider></WorkspaceConnectionProvider></WorkspaceRefreshProvider>;
}
