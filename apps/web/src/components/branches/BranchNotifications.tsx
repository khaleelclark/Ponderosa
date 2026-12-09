import NotificationsOutlinedIcon from '@mui/icons-material/NotificationsOutlined';
import {Alert,Badge,Button,IconButton,Stack,Tooltip,Typography} from '@mui/material';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {createContext,useContext,useEffect,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import type {BranchAttentionDto,WorkspaceNotificationDto} from '@ponderosa/core';
import {realApi,requestJson} from '../../api/real';
import {ApiRequestError} from '../../api/types';
import {isOpenAttention} from '../../attention';
import {branchAttentionRoute,branchRoutePath,branchWorkspaceRoute,type BranchRoute} from '../../branchesRouting';
import {useBranchChatOwner,useNotifications,useRoutedAgent} from '../../hooks/queries';
import {resourceUnavailable} from '../../workspaceAvailability';
import {notificationNavigationRoute} from '../../notificationNavigation';
import {NotificationPanel,type NotificationReturnPosition} from '../NotificationPanel';
import type {BranchNavigate} from './BranchNavigation';

type AttentionReturn = {id:string;top?:number;inbox?:NotificationReturnPosition};
const InboxContext = createContext<{
 openInbox():void;
 openNotification(item:WorkspaceNotificationDto,element:HTMLElement):void;
 unseen:number;
}>({openInbox(){},openNotification(){},unseen:0});
export const useBranchNotifications = () => useContext(InboxContext);

const readAttention = (id:string,signal?:AbortSignal) => requestJson<BranchAttentionDto>(
 `/api/branches/attention/${encodeURIComponent(id)}`,{signal,cache:'no-store'},
);

function unavailableMessage(unavailable=false):string {
 return unavailable
  ? 'This item is no longer available. Its record may have been removed or access may have changed.'
  : 'This item could not be loaded. Try again.';
}

/** One inbox survives workspace changes so Back can restore its loaded page and row. */
export function BranchNotificationsProvider({route,navigate,children,onDestination}:{
 route:BranchRoute;navigate:BranchNavigate;children:ReactNode;onDestination():void;
}) {
 const [open,setOpen]=useState(false),[restoreInbox,setRestoreInbox]=useState<NotificationReturnPosition>(),[pending,setPending]=useState<string>();
 const [failure,setFailure]=useState<{message:string;retry?:()=>void;fallback?:BranchAttentionDto['fallback']}>();
 const query=useNotifications(),client=useQueryClient();
 const projects=useQuery({queryKey:['branch-global-projects'],queryFn:()=>realApi.listProjects(),enabled:open});
 const inFlight=useRef<string>();
 const identity=useRef(route);identity.current=route;
 const close=()=>{setOpen(false);setRestoreInbox(undefined);setFailure(undefined);inFlight.current=undefined;setPending(undefined)};
 const openInbox=()=>{setRestoreInbox(undefined);setFailure(undefined);setOpen(true)};
 useLayoutEffect(()=>{
  const source:AttentionReturn|undefined=window.history.state?.branchAttentionReturn;
  if(!source){
   if(restoreInbox)close();
   return;
  }
  if(source.inbox){setRestoreInbox(source.inbox);setOpen(true);return;}
  if(restoreInbox)close();
  const restore=()=>{
    if(document.querySelector('[data-branch-home-scroll]')?.getAttribute('aria-busy')==='true')return false;
    const button=document.querySelector<HTMLElement>(`[data-home-attention="${CSS.escape(source.id)}"]`)
      ??document.querySelector<HTMLElement>('[data-branch-attention-heading]');
    if(!button)return false;
    const scroll=document.querySelector<HTMLElement>('[data-branch-home-scroll]');
    if(scroll && source.top!==undefined)scroll.scrollTop=source.top;
    button.focus({preventScroll:true});
    return true;
  };
  if(restore())return;
  const observer=new MutationObserver(()=>{if(restore())observer.disconnect()});
  const main=document.getElementById('main-content');
  if(main)observer.observe(main,{childList:true,subtree:true,attributes:true,attributeFilter:['aria-busy']});
  return ()=>observer.disconnect();
 },[route]);

 const go=(next:BranchRoute,source?:AttentionReturn)=>{
  navigate(next,false,()=>{
   close();
   onDestination();
  },()=>{
   if(source)window.history.replaceState({...window.history.state,branchAttentionReturn:source},'');
  });
 };
 const activate=async(item:WorkspaceNotificationDto,inbox?:NotificationReturnPosition,opener?:HTMLElement)=>{
  if(inFlight.current)return;
  const sourceRoute=identity.current;
  const source={id:item.id,inbox,
    top:opener?.closest('[data-branch-home-scroll]')?.scrollTop};
  inFlight.current=item.id;
  setFailure(undefined);
  setPending(item.id);
  try{
   if(item.action?.kind==='open_settings'){go({tab:'workflow',global:'providers'});return;}
   if(!isOpenAttention(item)&&item.status!=='resolved'&&!item.recoveredAt&&!item.branchExecutionId){
    const workspace=notificationNavigationRoute(item);
    if(workspace?.kind==='conversation'){
     const context=await realApi.getConversation(workspace.conversationId,1);
     const chat=context.conversation;
     if(sourceRoute===identity.current)go(branchWorkspaceRoute(chat,workspace),source);
     return;
    }
   }
   const result=await readAttention(item.id);
   if(sourceRoute!==identity.current||inFlight.current!==item.id)return;
   if(result.target){
    client.setQueryData(['branch-attention',item.id],result);
    go(branchAttentionRoute(result.target,item.id),source);
   }
   else {
    setFailure({message:unavailableMessage(result.state==='unavailable'),fallback:result.fallback});
    setOpen(true);
   }
  }catch{
   if(sourceRoute!==identity.current||inFlight.current!==item.id)return;
   setFailure({message:unavailableMessage(),retry:()=>void activate(item,inbox,opener)});
   setOpen(true);
  }finally{
   if(inFlight.current===item.id){inFlight.current=undefined;setPending(undefined);}
  }
 };
 const retry=()=>void query.refetch();
 const failureAction=failure?.retry?<Button onClick={failure.retry}>Try again</Button>:failure?.fallback?<Button onClick={()=>go(branchAttentionRoute(failure.fallback!))}>{failure.fallback.kind==='chat'?'Open Chat':'Open Workflow'}</Button>:undefined;
 const unseen=(query.data?.unacknowledgedActionCount??0)+(query.data?.unreadUpdateCount??0);
 return <InboxContext.Provider value={{openInbox,openNotification:(item,element)=>void activate(item,undefined,element),unseen}}>
  {children}
  <NotificationPanel open={open} projects={projects.data??[]} firstPage={query.data} firstPageRevision={query.successfulFetchRevision}
    getFirstPageRevision={query.getSuccessfulFetchRevision} loading={query.isPending} loadFailed={query.isError} onRetry={retry}
    onClose={()=>{
     if(restoreInbox){const state={...window.history.state};delete state.branchAttentionReturn;window.history.replaceState(state,'');}
     close();
    }} onNavigate={()=>go({tab:'workflow'})} onOpenSettings={()=>go({tab:'workflow',global:'notifications'})}
    onOpenNotification={(item,_work,position)=>activate(item,position)} productScoped externalError={failure?.message}
    externalErrorAction={failureAction} openingNotificationId={pending} returnPosition={restoreInbox}/>
 </InboxContext.Provider>;
}

export function BranchNotifications({presentation='icon',label}:{presentation?:'button'|'icon';label?:string}):JSX.Element {
 const {openInbox,unseen}=useBranchNotifications();
 return presentation==='icon'?<Tooltip title="Notifications"><IconButton aria-label={'Branches notifications'+(unseen?', '+unseen+' unread'+(unseen>99?' (99+ shown)':''):'')} onClick={openInbox}><Badge badgeContent={unseen||undefined} color="error" max={99}><NotificationsOutlinedIcon fontSize="small"/></Badge></IconButton></Tooltip>:<Button color="inherit" variant="text" onClick={openInbox}>{label??`Notifications (${unseen})`}</Button>;
}

export function useBranchAttention(route:BranchRoute,navigate:BranchNavigate) {
 const id=route.global?undefined:route.attentionId;
 const query=useQuery({queryKey:['branch-attention',id],queryFn:({signal})=>readAttention(id!,signal),
  enabled:Boolean(id),retry:false,staleTime:5000,refetchInterval:id?5000:false});
 const target=query.data?.target;
 const next=target&&branchAttentionRoute(target,id);
 const nextPath=next&&branchRoutePath(next);
 const matches=Boolean(nextPath&&branchRoutePath({...route,executionFilters:undefined})===nextPath);
 useEffect(()=>{
  if(!id||query.isFetching||query.isError||!next||matches)return;
  navigate({...next,executionFilters:next.branchId===route.branchId?route.executionFilters:undefined},true);
 },[id,query.isFetching,query.isError,nextPath,matches,navigate,route.branchId,route.executionFilters]);
 const transientFailure=query.error instanceof TypeError || (query.error instanceof ApiRequestError&&
   [429,500,502,503,504].includes(query.error.status));
 const retainGate=transientFailure&&query.isRefetchError&&query.data?.state==='open'&&target?.kind==='run'&&target.gateId;
 // The resolver identifies the record. Current owner reads authorize displaying its evidence.
 const activeTarget=matches&&(!query.isError||retainGate)?target:undefined;
 const chatTarget=activeTarget?.kind==='chat'||activeTarget?.kind==='work'?activeTarget:undefined;
 const workTarget=chatTarget?.kind==='work'?chatTarget:undefined;
 const owner=useBranchChatOwner(chatTarget?.chatId);
 const agent=useRoutedAgent(workTarget?.agentId,true);
 const chat=owner.data;
 const exactAgent=agent.data?.agent;
 const chatMatches=chat?.id===chatTarget?.chatId&&chat?.projectId===chatTarget?.projectId&&
  chat?.branchId===chatTarget?.branchId&&chat?.executionId===chatTarget?.executionId;
 const agentMatches=!workTarget||exactAgent?.id===workTarget.agentId&&exactAgent.projectId===workTarget.projectId&&
  exactAgent.conversationId===workTarget.chatId;
 const missing=Boolean(chatTarget&&(
  resourceUnavailable(owner.error)||owner.isSuccess&&!chatMatches||
  workTarget&&(resourceUnavailable(agent.error)||agent.isSuccess&&!agentMatches)
 ));
 const ownerError=chatTarget&&(owner.error||(workTarget&&agent.error));
 const locating=Boolean(chatTarget&&(owner.isPending||workTarget&&agent.isPending));
 const retryOwner=ownerError&&!missing?()=>{
  if(owner.isError)void owner.refetch();
  if(workTarget&&agent.isError)void agent.refetch();
 }:undefined;
 return {query,matches,missing,locating,retryOwner,target:missing||ownerError||locating?undefined:activeTarget};
}

export function BranchAttentionReason({attention,navigate}:{attention:ReturnType<typeof useBranchAttention>;navigate:BranchNavigate}) {
 const {query,matches,missing,locating,retryOwner}=attention;
 const heading=useRef<HTMLHeadingElement>(null);
 const unavailable=missing||resourceUnavailable(query.error)||(!query.isPending&&!query.isError&&!query.data?.target);
 const retry=!unavailable&&(query.isError?()=>void query.refetch():retryOwner);
 useEffect(()=>{
  if((retry||unavailable)&&document.activeElement===document.body)heading.current?.focus({preventScroll:true});
 },[Boolean(retry),unavailable]);
 if(query.isPending||(!retry&&!unavailable&&(locating||!matches)))return <Typography role="status" sx={{px:2,py:1}}>Locating the selected item…</Typography>;
 const state=query.data?.state;
 const label=state==='resolved'?'Resolved':state==='cancelled'?'Cancelled':state==='superseded'?'Superseded':undefined;
 const fallback=!query.isError&&!query.data?.target?query.data?.fallback:undefined;
 return <Alert severity={retry||unavailable?'warning':'info'} sx={{mx:1,my:.5,flexShrink:0,maxHeight:'25dvh',overflowY:'auto'}}
  action={retry?<Button onClick={retry}>Try again</Button>:unavailable&&fallback?<Button onClick={()=>navigate(branchAttentionRoute(fallback))}>{fallback.kind==='chat'?'Open Chat':'Open Workflow'}</Button>:undefined}>
  <Stack spacing={.25} sx={{overflowWrap:'anywhere'}}>
   <Typography ref={heading} tabIndex={-1} component="h2" variant="subtitle2">Why you’re here</Typography>
   {retry||unavailable?<Typography variant="body2">{unavailableMessage(unavailable)}</Typography>:<>
    {label&&<Typography variant="body2" fontWeight={650}>{[query.data?.stepName,query.data?.receiptResult??label].filter(Boolean).join(' · ')}{query.data?.receiptAt?` · ${new Date(query.data.receiptAt).toLocaleString()}`:''}</Typography>}
    {query.data?.receiptSelection&&<Typography variant="body2" sx={{whiteSpace:'pre-wrap'}}>{query.data.receiptSelection}</Typography>}
    <Typography variant="body2" sx={{whiteSpace:'pre-wrap'}}>{query.data?.reason??'This notice links to the selected record.'}</Typography>
   </>}
  </Stack>
 </Alert>;
}
