import {WorkspaceQueryError,WorkspaceQueryErrors} from "../WorkspaceQueryError";
import {workspaceRead} from "../../workspaceAvailability";
import AccountTreeOutlinedIcon from '@mui/icons-material/AccountTreeOutlined';
import AddIcon from '@mui/icons-material/Add';
import FileUploadOutlinedIcon from '@mui/icons-material/FileUploadOutlined';
import {Alert, Box, Button, Paper, Stack, Typography} from '@mui/material';
import type {EngineDto} from '@ponderosa/core';
import {useRef} from 'react';
import {branchAttentionPresentation, isOpenAttention} from '../../attention';
import type {BranchRoute} from '../../branchesRouting';
import {engineAvailabilityPresentation} from '../../conversationEngine';
import {branchHomeItems, useBranchHome} from '../../hooks/useBranchHome';
import {HomeFirstItem, HomeItemCard, HomeLayout, HomeSection, HomeSummaryCard, homeItemsGridSx, homeSummaryGridSx} from '../HomeView.parts';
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
    :<Paper variant="outlined" sx={{p:2}}><Typography color="text.secondary">{section==='activeExecutions'?'No executions are active right now.':'Finished workflow executions will appear here.'}</Typography></Paper>}
   {query.isFetchNextPageError?<Alert severity="warning">Next page unavailable · current results retained</Alert>:null}
   {query.hasNextPage?<Button sx={{alignSelf:'flex-start'}} disabled={query.isFetchingNextPage} onClick={()=>void query.fetchNextPage({cancelRefetch:false})}>{query.isFetchingNextPage?'Loading…':query.isFetchNextPageError?'Retry Next Page':section==='activeExecutions'?'Load More Active Executions':'Load More Outcomes'}</Button>:null}
  </Stack>;
 };
 const newWorkflow=<Button variant="contained" startIcon={<AddIcon/>} disabled={creating} onClick={event=>onCreate(event.currentTarget)} sx={{alignSelf:'flex-start',minHeight:44}}>New Workflow</Button>;
 return <HomeLayout fill scrollMarker title="Workflows" context="Across your workflows" loading={loading} status={loading?'Loading Home summary':initialError?'Home summary unavailable':partialError?'Home summary could not be fully loaded':refreshError?'Home refresh failed. Last loaded results are still available.':'Home summary loaded'}>
   {Boolean(data?.workflowCount)&&newWorkflow}
   <Box sx={homeSummaryGridSx}>
    <HomeSummaryCard label="Active Executions" value={data?.activeExecutionCount??(initialError?'Unavailable':'Loading')} onClick={()=>{working.current?.scrollIntoView({block:'start'});working.current?.focus({preventScroll:true})}}/>
    <HomeSummaryCard label="Needs Attention" value={data?.openActionCount??(initialError?'Unavailable':'Loading')} onClick={openInbox}/>
    <HomeSummaryCard label="Provider Health" value={enginesLoaded?provider.label:enginesError?'Unavailable':'Loading'} compactValue={enginesLoaded&&provider.label==='Engine Ready'?'Ready':undefined} onClick={()=>onNavigate({tab:'workflow',global:'providers'})}/>
   </Box>
   <WorkspaceQueryErrors reads={reads} reportOnly={Boolean(initialError)}/>
   {initialError&&<WorkspaceQueryError initial read={reads.find(read=>read.error)!}/>}
   {data?.workflowCount!==0&&!enginesError&&enginesLoaded&&provider.severity==='warning'?<Alert severity="warning" action={<Button color="inherit" onClick={()=>onNavigate({tab:'workflow',global:'providers'})}>Provider Settings</Button>}>Agent provider access needs attention · Workflows without Agent steps are available</Alert>:null}
   {data?.workflowCount===0?<HomeFirstItem icon={<AccountTreeOutlinedIcon color="action" sx={{fontSize:42,mb:1}}/>} title="Start your first workflow" description="Try a sample approval. It runs without an AI provider or a working folder.">
    <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" justifyContent="center"><Button variant="contained" disabled={creating} onClick={onExample}>Try an example</Button>{newWorkflow}<Button startIcon={<FileUploadOutlinedIcon/>} onClick={onImport}>Import Workflow</Button></Stack>
   </HomeFirstItem>:null}
   <HomeSection title="Needs Attention" description="Decisions and blockers that still need you." action={data?.openActionCount?<Button onClick={openInbox}>View All</Button>:undefined}>
    <Box data-branch-attention-heading tabIndex={-1} aria-label="Needs Attention"/>
    {data?.attention.items.length?<Box sx={homeItemsGridSx}>{data.attention.items.filter(isOpenAttention).map(item=>{
     const card=branchAttentionPresentation(item,item.branchId?data.branchNames[item.branchId]:undefined);
     return <Paper key={item.id} component="article" variant="outlined" sx={{p:1.5,minWidth:0,overflowWrap:'anywhere'}}>
      <Stack spacing={.5}>
       <Typography component="h3" variant="subtitle2">{card.title}</Typography>
       <Typography variant="body2" fontWeight={650}>{card.scope}</Typography>
       <Typography variant="body2" color="text.secondary">{card.summary}</Typography>
       <Typography variant="caption" color="text.secondary">{new Date(item.createdAt).toLocaleString()}{item.contextPreview?` · ${item.contextPreview}`:item.branchExecutionId?` · Run ${item.branchExecutionId.slice(-8)}`:''}</Typography>
       <Button data-home-attention={item.id} size="small" sx={{alignSelf:'start'}}
        onClick={event=>openNotification(item,event.currentTarget)}>{card.action}</Button>
       <Box component="details"><Typography component="summary" variant="caption" sx={{cursor:'pointer'}}>Details</Typography>
        <Typography variant="caption">{card.reference} · Notice {item.id}</Typography>
       </Box>
      </Stack>
     </Paper>;
    })}</Box>
     :initialError?<Typography color="text.secondary">Notifications are unavailable.</Typography>:!data?<Typography color="text.secondary">Loading notifications…</Typography>:<Paper variant="outlined" sx={{p:2}}><Typography color="text.secondary">{data?.openActionCount?'Open Notifications to review the remaining attention items.':'Nothing currently needs your attention.'}</Typography></Paper>}
   </HomeSection>
   <Box ref={working} tabIndex={-1} sx={{outline:'none'}}><HomeSection title="Working Now" description="Queued, running, and waiting executions across workflows.">{executionSection('activeExecutions')}</HomeSection></Box>
   <HomeSection title="Recent Outcomes" description="Recently finished workflow executions.">{executionSection('recentOutcomes')}</HomeSection>
  </HomeLayout>;
}
