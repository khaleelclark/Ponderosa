import {WorkspaceQueryError,WorkspaceQueryErrors} from "../WorkspaceQueryError";
import {workspaceRead} from "../../workspaceAvailability";
import AccountTreeOutlinedIcon from '@mui/icons-material/AccountTreeOutlined';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import PendingActionsOutlinedIcon from '@mui/icons-material/PendingActionsOutlined';
import AddIcon from '@mui/icons-material/Add';
import FileUploadOutlinedIcon from '@mui/icons-material/FileUploadOutlined';
import {Alert, Box, Button, ListItemButton, Stack, Typography} from '@mui/material';
import type {EngineDto} from '@ponderosa/core';
import {useRef} from 'react';
import {branchAttentionPresentation, isOpenAttention} from '../../attention';
import type {BranchRoute} from '../../branchesRouting';
import {engineAvailabilityPresentation} from '../../conversationEngine';
import {branchHomeItems, useBranchHome} from '../../hooks/useBranchHome';
import {HomeFirstItem, HomeItemCard, HomeLayout, HomeSection, homeItemsGridSx} from '../HomeView.parts';
import {branchOperationalStatusKinds} from './executionPresentation';
import {useBranchNotifications} from './BranchNotifications';


export function BranchHome({engines, enginesLoaded, enginesError, onNavigate, onCreate, onExample, onImport, creating}: {
 engines: EngineDto[]; enginesLoaded: boolean; enginesError?: string; onRetryEngines():void;
 onNavigate(route:BranchRoute):void; onCreate(opener:HTMLButtonElement):void; onExample():void; onImport():void; creating:boolean;
}):JSX.Element {
 const {data, active, outcomes}=useBranchHome();
 const {openInbox,openNotification}=useBranchNotifications();
 const working=useRef<HTMLDivElement>(null);
 const provider=engineAvailabilityPresentation(engines);
 const initialError=!data&&(active.isError||outcomes.isError);
 const refreshError=Boolean(data&&((active.isRefetchError&&!active.isFetchNextPageError)||(outcomes.isRefetchError&&!outcomes.isFetchNextPageError)));
 const loading=(!data&&!initialError)||(!active.data&&active.isPending)||(!outcomes.data&&outcomes.isPending);
 const partialError=(!active.data&&active.isError)||(!outcomes.data&&outcomes.isError);
 const reads=[workspaceRead("branches","Active Executions",active),workspaceRead("branches","Recent Outcomes",outcomes)];
 const executionSection=(section:'activeExecutions'|'recentOutcomes')=>{
  const query=section==='activeExecutions'?active:outcomes;
  const rows=branchHomeItems(query.data?.pages,section);
  return <Stack spacing={1}>
   {rows.length?<Box sx={homeItemsGridSx}>{rows.map(item=><HomeItemCard key={item.id}
    icon={<AccountTreeOutlinedIcon/>} title={item.branchName}
    detail={`Execution ${item.id.slice(0,8)} · ${new Date(section==='activeExecutions'?item.createdAt:item.updatedAt).toLocaleString()}${item.parentExecutionId?` · Child of ${item.parentExecutionId.slice(0,8)}`:''}`}
    status={branchOperationalStatusKinds[item.operational.state]} statusLabel={item.operational.label} statusBelow multilineDetail
    onClick={()=>onNavigate({branchId:item.branchId,tab:'executions',executionId:item.id})}/>)}</Box>
    :!query.data&&query.isError?<Typography color="text.secondary">Unavailable</Typography>
    :!query.data?<Typography color="text.secondary">Loading {section==='activeExecutions'?'active executions':'recent outcomes'}…</Typography>
    :<Typography color="text.secondary">{section==='activeExecutions'?'No executions are active right now.':'Finished workflow executions will appear here.'}</Typography>}
   {query.isFetchNextPageError?<Alert severity="warning">Next page unavailable · current results retained</Alert>:null}
   {query.hasNextPage?<Button sx={{alignSelf:'flex-start'}} disabled={query.isFetchingNextPage} onClick={()=>void query.fetchNextPage({cancelRefetch:false})}>{query.isFetchingNextPage?'Loading…':query.isFetchNextPageError?'Retry Next Page':section==='activeExecutions'?'Load More Active Executions':'Load More Outcomes'}</Button>:null}
  </Stack>;
 };
 const newWorkflow=<Button variant="contained" startIcon={<AddIcon/>} disabled={creating} onClick={event=>onCreate(event.currentTarget)} sx={{alignSelf:'flex-start',minHeight:44}}>New Workflow</Button>;
 return <HomeLayout fill scrollMarker title="Workflows" context="Across your workflows" loading={loading} status={loading?'Loading Home summary':initialError?'Home summary unavailable':partialError?'Home summary could not be fully loaded':refreshError?'Home refresh failed. Last loaded results are still available.':'Home summary loaded'}>
   <Stack direction="row" useFlexGap flexWrap="wrap" justifyContent="space-between" alignItems="center" gap={1}>
    <Stack direction="row" useFlexGap flexWrap="wrap" gap={.75} alignItems="center">
     <Button variant="text" color="inherit" onClick={()=>{working.current?.scrollIntoView({block:'start'});working.current?.focus({preventScroll:true})}}>
      {data ? `${data.activeExecutionCount} active` : 'Active executions'}
     </Button>
     <Button variant="text" color="inherit" onClick={()=>onNavigate({tab:'workflow',global:'providers'})}>
      {enginesLoaded?provider.label:enginesError?'Providers unavailable':'Providers'}
     </Button>
    </Stack>
    {Boolean(data?.workflowCount)&&newWorkflow}
   </Stack>
   <WorkspaceQueryErrors reads={reads} reportOnly={Boolean(initialError)}/>
   {initialError&&<WorkspaceQueryError initial read={reads.find(read=>read.error)!}/>}
   {data?.workflowCount!==0&&!enginesError&&enginesLoaded&&provider.severity==='warning'?<Alert severity="warning" action={<Button color="inherit" onClick={()=>onNavigate({tab:'workflow',global:'providers'})}>Provider Settings</Button>}>Agent provider access needs attention · Workflows without Agent steps are available</Alert>:null}
   {data?.workflowCount===0?<HomeFirstItem icon={<AccountTreeOutlinedIcon color="action" sx={{fontSize:42,mb:1}}/>} title="Start your first workflow" description="Try a sample approval. It runs without an AI provider or a working folder.">
    <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" justifyContent="center"><Button variant="contained" disabled={creating} onClick={onExample}>Try an example</Button>{newWorkflow}<Button startIcon={<FileUploadOutlinedIcon/>} onClick={onImport}>Import Workflow</Button></Stack>
   </HomeFirstItem>:null}
   <HomeSection title="Needs Attention" description="Decisions and blockers that still need you." action={data?.openActionCount?<Stack direction="row" alignItems="center" gap={.5}><Typography variant="caption" color="text.secondary">{data.openActionCount}</Typography><Button variant="text" onClick={openInbox}>View All</Button></Stack>:undefined}>
    <Box data-branch-attention-heading tabIndex={-1} aria-label="Needs Attention"/>
    {data?.attention.items.length?<Stack component="ul" sx={{p:0,m:0,listStyle:'none'}}>{data.attention.items.filter(isOpenAttention).map(item=>{
     const card=branchAttentionPresentation(item,item.branchId?data.branchNames[item.branchId]:undefined);
     return <Box key={item.id} component="li" sx={{borderBottom:1,borderColor:'divider',minWidth:0}}>
      <ListItemButton component="button" data-home-attention={item.id} aria-label={`${card.action} · ${card.title}`}
       onClick={event=>openNotification(item,event.currentTarget)} sx={{width:'100%',textAlign:'left',gap:1.25,py:.75,px:1}}>
       {item.severity==='urgent'?<ErrorOutlineIcon color="error" fontSize="small"/>:<PendingActionsOutlinedIcon color="warning" fontSize="small"/>}
       <Stack component="span" spacing={.125} sx={{minWidth:0,flex:1,overflowWrap:'anywhere'}}>
        <Typography component="span" variant="subtitle2">{card.title}</Typography>
        {card.scope&&<Typography component="span" variant="caption" color="text.secondary">{card.scope}</Typography>}
        <Typography component="span" variant="body2" color="text.secondary">{card.summary}</Typography>
       </Stack>
       <ChevronRightIcon color="action" fontSize="small"/>
      </ListItemButton>
      <Box component="details" sx={{px:1,pb:.5,pl:4.75,overflowWrap:'anywhere'}}>
       <Typography component="summary" variant="caption" sx={{cursor:'pointer'}}>Details</Typography>
       <Typography variant="caption">{card.reference} · Notice {item.id} · {new Date(item.createdAt).toLocaleString()}</Typography>
      </Box>
     </Box>;
    })}</Stack>
     :initialError?<Typography color="text.secondary">Notifications are unavailable.</Typography>:!data?<Typography color="text.secondary">Loading notifications…</Typography>:<Typography color="text.secondary">{data.openActionCount?'Open Notifications to review the remaining attention items.':'Nothing currently needs your attention.'}</Typography>}
   </HomeSection>
   <Box ref={working} tabIndex={-1} sx={{outline:'none'}}><HomeSection title="Working Now" description="Queued, running, and waiting executions across workflows.">{executionSection('activeExecutions')}</HomeSection></Box>
   <HomeSection title="Recent Outcomes" description="Recently finished workflow executions.">{executionSection('recentOutcomes')}</HomeSection>
  </HomeLayout>;
}
