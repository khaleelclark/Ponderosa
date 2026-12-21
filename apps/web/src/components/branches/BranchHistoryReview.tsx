import {useRef,useState} from 'react';
import {useInfiniteQuery,useMutation} from '@tanstack/react-query';
import {Alert,Button,Checkbox,Dialog,DialogActions,DialogContent,DialogTitle,FormControlLabel,MenuItem,Stack,TextField,Typography} from '@mui/material';
import type {BranchHistoricalCheckpointDto,BranchHostGraphReviewDto,BranchHostRequestReviewDto,BranchHostRequestAdoption,BranchHostGraphRestoreInput,BranchHistoricalRewindInput} from '@ponderosa/core';
import {requestJson} from '../../api/real';
import {ApiRequestError} from '../../api/types';
import {createClientId} from '../../clientId';
import {historyActionAvailable,historyReviewMatches} from './branchHistoryReviewEvidence';
import {ConfirmDialog} from '../ConfirmationDialogs';

const recoveryLimits={
 retired_generation:'Retired Agent generation · evidence only',
 uncertain_outcome:'An unresolved attempt or Agent request requires reconciliation',
 agent_requests:'Saved Agent requests require fresh review',
 managed_resources:'Managed resources require their own recovery review',
 human_gates:'Human decisions limit automatic restoration',
 unsupported_frontier:'No supported restore frontier was verified',
} satisfies Record<NonNullable<BranchHistoricalCheckpointDto['recoveryLimit']>,string>;

function checkpointTime(checkpoint:BranchHistoricalCheckpointDto):string {
 if(checkpoint.capturedAt)return 'Captured '+new Date(checkpoint.capturedAt).toLocaleString();
 if(checkpoint.lastActivityAt)return 'Capture time unavailable · last recorded activity '+new Date(checkpoint.lastActivityAt).toLocaleString();
 return 'Capture time unavailable';
}

function checkpointContents({contents}:BranchHistoricalCheckpointDto):string {
 const counts=[[contents.stepVisits,'step visit'],[contents.savedResults,'saved result'],[contents.requests,'Agent request'],
  [contents.resources,'managed resource'],[contents.gates,'review gate']] as const;
 return counts.filter(([count],index)=>index<3||count>0).map(([count,label])=>`${count} ${label}${count===1?'':'s'}`).join(' · ');
}

type Action='adopt'|'restore'|'rewind';
type Review={kind:'request';value:BranchHostRequestReviewDto}|{kind:'graph';value:BranchHostGraphReviewDto};
type Submission={action:Action;body:BranchHostRequestAdoption|BranchHostGraphRestoreInput|BranchHistoricalRewindInput};
export function BranchHistoryReview({branchId,executionId,enabled,onChanged}:{branchId:string;executionId:string;enabled:boolean;onChanged():void}):JSX.Element {
 const [open,setOpen]=useState(false),[checkpoint,setCheckpoint]=useState<BranchHistoricalCheckpointDto>(),[action,setAction]=useState<Action>('adopt'),[requestId,setRequestId]=useState('');
 const [review,setReview]=useState<Review>(),[instruction,setInstruction]=useState(''),[mode,setMode]=useState<'reconcile'|'independent'>('reconcile');
 const [effects,setEffects]=useState(false),[bindings,setBindings]=useState(false),[secrets,setSecrets]=useState(false),[confirm,setConfirm]=useState(false),[receipt,setReceipt]=useState<unknown>();
 const submissionStorageKey=`branch-history-submission:${branchId}:${executionId}`;
 const [pendingSubmission,setPendingSubmission]=useState<Submission|undefined>(()=>{try{return JSON.parse(localStorage.getItem(submissionStorageKey)??'null')??undefined;}catch{return undefined;}});
 const submitting=useRef(false),epoch=useRef(0);
 const base=`/api/branches/${encodeURIComponent(branchId)}/executions/${encodeURIComponent(executionId)}`;
 const checkpoints=useInfiniteQuery({queryKey:['branch-history-checkpoints',branchId,executionId],initialPageParam:undefined as number|undefined,queryFn:({pageParam})=>requestJson<BranchHistoricalCheckpointDto[]>(`${base}/historical-checkpoints${pageParam===undefined?'':`?before=${pageParam}`}`),getNextPageParam:page=>page.length?Math.min(...page.map(item=>item.id)):undefined,enabled:open,retry:false});
 const clearReview=()=>{epoch.current++;setReview(undefined);setEffects(false);setBindings(false);setSecrets(false);setConfirm(false);setReceipt(undefined);};
 const loadReview=useMutation({mutationFn:async()=>{
  if(!checkpoint||!historyActionAvailable(action,checkpoint))throw new Error('Choose a supported checkpoint for this action.');
  const token=epoch.current,selection={checkpointId:checkpoint.id,expectedHash:checkpoint.contentHash};
  const value:Review=action==='adopt'?{kind:'request',value:await requestJson<BranchHostRequestReviewDto>(`${base}/host-request-review`,{method:'POST',body:JSON.stringify({...selection,requestId:requestId.trim()})})}:{kind:'graph',value:await requestJson<BranchHostGraphReviewDto>(`${base}/host-graph-review`,{method:'POST',body:JSON.stringify(selection)})};
  if(!historyReviewMatches(value,branchId,executionId,checkpoint,requestId.trim()))throw new Error('The review belongs to another source. Reload the checkpoint.');
  return {token,value};
 },onSuccess:result=>{if(result.token!==epoch.current)return;setReview(result.value);setEffects(false);setBindings(false);setSecrets(false);setConfirm(false);}});
 const submit=useMutation({mutationFn:(input:Submission)=>{localStorage.setItem(submissionStorageKey,JSON.stringify(input));setPendingSubmission(input);return requestJson(`${base}/${input.action==='adopt'?'adopt-host-request':input.action==='restore'?'restore-host-graph':'rewind-historical'}`,{method:'POST',body:JSON.stringify(input.body)});},onSuccess:result=>{localStorage.removeItem(submissionStorageKey);setPendingSubmission(undefined);setReceipt(result);setConfirm(false);onChanged();},onError:error=>{
  if(error instanceof ApiRequestError&&error.status>=400&&error.status<500){localStorage.removeItem(submissionStorageKey);setPendingSubmission(undefined);}
  if(error instanceof ApiRequestError&&error.status===409){clearReview();loadReview.mutate();onChanged();}
  setConfirm(false);
 },onSettled:()=>{submitting.current=false;}});
 const unconfirmed=Boolean(pendingSubmission)&&!submit.isPending;
 const locked=submit.isPending||unconfirmed;
 const requests=review?.kind==='request'?[review.value]:review?.value.requests??[];
 const changed=requests.some(item=>item.current.versionChanged||item.current.bindingsChanged||item.current.configurationChanged);
 const needsSecrets=requests.some(item=>item.current.requiredSecretRefs.length>0);
 const available=historyActionAvailable(action,checkpoint);
 const ready=enabled&&available&&Boolean(review)&&effects&&(action!=='adopt'||Boolean(instruction.trim())&&(mode==='reconcile'||!requests.some(item=>item.request.state==='outcome_unknown'))&&(!changed||bindings)&&(!needsSecrets||secrets));
 const apply=()=>{
  if(submitting.current)return;
  if(unconfirmed&&pendingSubmission){submitting.current=true;submit.mutate(pendingSubmission);return;}
  if(!ready||!review||!checkpoint)return;
  const selection={checkpointId:checkpoint.id,expectedHash:checkpoint.contentHash},commandKey=createClientId();
  let input:Submission;
  if(action==='adopt'&&review.kind==='request')input={action,body:{...selection,requestId:review.value.source.requestId,reviewHash:review.value.reviewHash,commandKey,instruction:instruction.trim(),mode,...(changed?{acknowledgeChangedBindings:bindings}:{}),...(needsSecrets?{acknowledgeSecretBindings:secrets}:{})}};
  else if(action==='restore'&&review.kind==='graph')input={action,body:{...selection,reviewHash:review.value.reviewHash,commandKey,reconcileEffects:true}};
  else if(action==='rewind'&&review.kind==='graph')input={action,body:{...selection,commandKey,graphReview:{reviewHash:review.value.reviewHash,reconcileEffects:true}}};
  else return;
  submitting.current=true;submit.mutate(input);
 };
 const reset=()=>{clearReview();loadReview.reset();submit.reset();};
 return <>
  <Button disabled={!enabled} onClick={()=>{if(!pendingSubmission)clearReview();setOpen(true);}}>Review Saved Work</Button>
  <Dialog open={open} fullWidth maxWidth="md" disableEscapeKeyDown={locked} onClose={()=>{if(!locked){epoch.current++;setOpen(false);}}}>
   <DialogTitle>Review Saved Work</DialogTitle>
   <DialogContent><Stack spacing={2} sx={{pt:1}}>
    <Typography>Choose a checkpoint to review a saved request or request graph.</Typography>
    {!enabled&&<Alert severity="warning">Refresh this Run before applying changes.</Alert>}
    {checkpoints.error&&<Alert severity="error" action={<Button onClick={()=>void checkpoints.refetch()}>Reload</Button>}>{checkpoints.error.message}</Alert>}
    {checkpoints.data&&!checkpoints.data.pages.some(page=>page.length)&&!checkpoints.error&&<Typography color="text.secondary">No saved checkpoints are available for this run.</Typography>}
    {Boolean(checkpoints.data?.pages.some(page=>page.length))&&<>
    <TextField select label="Saved Checkpoint" value={checkpoint?.id??''}
     SelectProps={{renderValue:()=>checkpoint?`Checkpoint ${checkpoint.id} · ${checkpointTime(checkpoint)}`:''}}
     sx={{'& .MuiSelect-select':{whiteSpace:'normal',overflowWrap:'anywhere'}}} disabled={locked||loadReview.isPending} onChange={event=>{reset();setCheckpoint(checkpoints.data?.pages.flat().find(item=>item.id===Number(event.target.value)));}}>
     {checkpoints.data?.pages.flat().map(item=><MenuItem key={item.id} value={item.id} sx={{whiteSpace:'normal',overflowWrap:'anywhere'}}>
      <Stack sx={{minWidth:0}}>
       <Typography variant="body2" fontWeight={600}>{checkpointTime(item)}</Typography>
       <Typography variant="body2">Checkpoint {item.id} · {checkpointContents(item)}</Typography>
       <Typography variant="caption" color="text.secondary">{item.restoreSupported?'Supported restore frontier':item.recoveryLimit?recoveryLimits[item.recoveryLimit]:'Restore unavailable'}</Typography>
      </Stack>
     </MenuItem>)}
    </TextField>
    {checkpoint&&<Typography variant="body2" color="text.secondary">{checkpointContents(checkpoint)}</Typography>}
    {checkpoints.hasNextPage&&<Button disabled={checkpoints.isFetchingNextPage||locked} onClick={()=>void checkpoints.fetchNextPage()}>Older Checkpoints</Button>}
    <TextField select label="Action" value={action} disabled={locked||loadReview.isPending} onChange={event=>{reset();setAction(event.target.value as Action);}}>
     <MenuItem value="adopt">Start Reviewed Request</MenuItem><MenuItem value="restore" disabled={!historyActionAvailable('restore',checkpoint)}>Restore Request Graph</MenuItem><MenuItem value="rewind" disabled={!historyActionAvailable('rewind',checkpoint)}>Rewind Run With Request Graph</MenuItem>
    </TextField>
    {checkpoint&&!checkpoint.restoreSupported&&<Alert severity="info">
     {checkpoint.recoveryLimit?recoveryLimits[checkpoint.recoveryLimit]:'Restore unavailable'}. Individual Request review is available when the checkpoint contains the Request.
    </Alert>}
    {action==='adopt'&&<TextField label="Source Request ID" value={requestId} disabled={locked||loadReview.isPending} onChange={event=>{reset();setRequestId(event.target.value);}}/>}
    <Button disabled={!enabled||!available||locked||loadReview.isPending||!checkpoint||action==='adopt'&&!requestId.trim()} onClick={()=>{clearReview();submit.reset();loadReview.mutate();}}>Review Current Scope</Button>
    </>}
    {checkpoints.isPending&&<Typography role="status">Loading checkpoints…</Typography>}
    {loadReview.error&&<Alert severity="error">{loadReview.error.message}</Alert>}
    {unconfirmed&&!submit.error&&<Alert severity="warning">Earlier submission unconfirmed · reconcile retained submission before another action</Alert>}
    {submit.error&&<Alert severity="warning">{unconfirmed?'Submission unconfirmed. Keep this dialog open; reconcile the same submission.':submit.error.message}</Alert>}
    {review&&<>
     <Alert severity="info">Historical facts · evidence only · no completed-effect replay</Alert>
     {requests.map(item=><Stack key={item.source.requestId} spacing={0.5}>
      <Typography fontWeight={600}>Request · saved {item.request.state.replaceAll('_',' ')} · current {item.current.requestState?.replaceAll('_',' ')??'unavailable'}</Typography>
      <Typography variant="body2">Changed: {[item.current.versionChanged&&'workflow',item.current.bindingsChanged&&'bindings',item.current.configurationChanged&&'configuration'].filter(Boolean).join(', ')||'none'} · restrictions: {item.current.recipientRestrictions.join(', ')||'none'} · secrets: {item.current.requiredSecretRefs.join(', ')||'none'}</Typography>
     </Stack>)}
     <details><summary>Saved Evidence And Current Configuration</summary><Typography component="pre" sx={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',maxHeight:320,overflow:'auto',fontSize:12}}>{JSON.stringify({branchId,executionId,checkpoint,review},null,2)}</Typography></details>
     {action==='adopt'&&<>
      <TextField select label="New Work" value={mode} disabled={locked} onChange={event=>setMode(event.target.value as typeof mode)}><MenuItem value="reconcile">Reconcile Earlier Effects</MenuItem><MenuItem value="independent" disabled={requests.some(item=>item.request.state==='outcome_unknown')}>Independent Instruction</MenuItem></TextField>
      <TextField multiline minRows={2} label="Fresh Instruction" value={instruction} disabled={locked} onChange={event=>setInstruction(event.target.value)}/>
      {changed&&<FormControlLabel control={<Checkbox checked={bindings} disabled={locked} onChange={(_,value)=>setBindings(value)}/>} label="Use The Changed Current Workflow, Bindings And Configuration"/>}
      {needsSecrets&&<FormControlLabel control={<Checkbox checked={secrets} disabled={locked} onChange={(_,value)=>setSecrets(value)}/>} label="Use The Listed Current Secret Bindings For This New Work"/>}
     </>}
     <FormControlLabel control={<Checkbox checked={effects} disabled={locked} onChange={(_,value)=>setEffects(value)}/>} label="I reviewed the original scope and reconciled external effects"/>
    </>}
    {receipt!==undefined&&<Alert severity="success"><Typography>Accepted</Typography><details><summary>Review receipt</summary><Typography component="pre" sx={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',fontSize:12}}>{JSON.stringify(receipt,null,2)}</Typography></details></Alert>}
   </Stack></DialogContent>
   <DialogActions><Button disabled={locked} onClick={()=>{epoch.current++;setOpen(false);}}>Close</Button>{unconfirmed?<Button onClick={apply}>Reconcile Submission</Button>:<Button variant="contained" disabled={!ready||submit.isPending||loadReview.isPending||receipt!==undefined} onClick={()=>setConfirm(true)}>Continue</Button>}</DialogActions>
  </Dialog>
  <ConfirmDialog open={confirm} title={action==='adopt'?'Start reviewed Request?':action==='restore'?'Restore Request graph?':'Rewind Run with reviewed graph?'} confirmLabel="Apply Reviewed Action" cancelLabel="Back" pending={submit.isPending} confirmDisabled={!ready||loadReview.isPending} error={submit.error?.message} onCancel={()=>{if(!locked)setConfirm(false);}} onConfirm={apply}><Typography>{action==='adopt'?'Creates a fresh Request for the original recipient.':action==='restore'?'Creates mapped Requests and Joins; eligible work may run.':'Creates a new Run with mapped Requests and Joins; eligible work may run.'}</Typography></ConfirmDialog>
 </>;
}
