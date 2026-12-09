import {Alert,Box,Button,Stack,Typography} from '@mui/material';
import {useMemo} from 'react';
import {useQuery} from '@tanstack/react-query';
import type {BranchDiagnosticDto} from '@ponderosa/core';
import {requestJson} from '../../api/real';
import {copyText} from '../../clipboard';
import {useMutationNotification} from '../MutationNotifications';
import {branchAttentionRoute,branchRoutePath,type BranchRoute} from '../../branchesRouting';

export function useBranchDiagnostic(id: string | undefined) {
 const query=useQuery({
  queryKey:['branch-diagnostic',id],
  queryFn:({signal})=>requestJson<BranchDiagnosticDto>(`/api/branches/diagnostics/${encodeURIComponent(id!)}`,{signal,cache:'no-store'}),
  enabled:Boolean(id),retry:false,refetchInterval:5000,
 });
 const observation: BranchDiagnosticDto|undefined=query.data;
 const pending=Boolean(id)&&(query.isPending||query.isFetching&&!query.isFetchedAfterMount);
 const details=observation?.state==='available'&&!query.isError&&!pending?observation:undefined;
 const target=details?.target;
 const destination=useMemo<BranchRoute|undefined>(()=>target?branchAttentionRoute(target):undefined,[target]);
 return {query,details,destination,pending};
}

const submissionLabels = {
 not_dispatched:'Submission blocked before dispatch',
 blocked:'Submission blocked',
 uncertain:'Submission outcome uncertain',
} as const;
const recordLabels = {run:'Agent Run',delivery:'Delivery receipt',message:'Sent message',request:'Request receipt'} as const;

export function BranchDiagnosticReason({id,diagnostic,onClose}:{id:string;diagnostic:ReturnType<typeof useBranchDiagnostic>;onClose():void}) {
 const {query,details,pending}=diagnostic;
 const notify=useMutationNotification();
 const copyLink=()=>{
  const url=new URL(branchRoutePath({tab:'workflow',diagnosticId:id}),window.location.origin);
  void copyText(url.href).then(()=>notify({message:'Diagnostic link copied',key:'copy-branch-diagnostic'}),
   ()=>notify({message:'Could not copy the diagnostic link',severity:'error',key:'copy-branch-diagnostic'}));
 };
 return <Alert severity={details||pending?'info':'warning'}
  sx={{mx:1,my:.5,flexShrink:0,minWidth:0,maxHeight:details?.target?'32dvh':undefined,overflowY:'auto','& .MuiAlert-message':{minWidth:0}}}>
  <Stack spacing={.5} sx={{overflowWrap:'anywhere'}}>
   <Typography component="h2" variant="subtitle2">Why you’re here</Typography>
   {pending?<Typography role="status" variant="body2">Locating the Job Radar record…</Typography>:details?<>
    <Typography variant="body2" fontWeight={650}>{details.agentName}{details.record&&' · '+recordLabels[details.record.kind]}</Typography>
    <Typography variant="body2">{details.approvalRecorded?'Approval recorded · ':''}Packet revision {details.packetRevision}</Typography>
    <Typography variant="body2" fontWeight={650}>{submissionLabels[details.submissionState]}</Typography>
    <Typography variant="body2" sx={{whiteSpace:'pre-wrap'}}>{details.blocker}</Typography>
    {details.record?.kind!=='run'&&<Typography variant="body2">Agent Run evidence is pending.{!details.record&&' No delivery or Request receipt is recorded yet.'}</Typography>}
    <Typography variant="body2">{details.submissionState==='uncertain'
     ? 'Check the submission outcome in Job Radar before considering another attempt.'
     : 'Review the current application and available actions in Job Radar.'}</Typography>
    {details.returnUrl&&<Button component="a" href={details.returnUrl} referrerPolicy="no-referrer" size="small" sx={{alignSelf:'start'}}>Back to Job Radar</Button>}
    <Box component="details">
     <Typography component="summary" variant="body2">Technical Details</Typography>
     <Typography variant="body2">Attempt reference {id}</Typography>
     {details.record&&<Typography variant="body2">{recordLabels[details.record.kind]} ID {details.record.id}</Typography>}
     <Button onClick={copyLink} size="small">Copy diagnostic link</Button>
    </Box>
   </>:<>
    <Typography variant="body2">This Job Radar record is unavailable. Its evidence may have been removed or access may have changed.</Typography>
    <Button onClick={()=>void query.refetch()} size="small" sx={{alignSelf:'start'}}>Check again</Button>
   </>}
   {!details?.target&&<Button onClick={onClose} size="small" sx={{alignSelf:'start'}}>Open Workflows Home</Button>}
  </Stack>
 </Alert>;
}
