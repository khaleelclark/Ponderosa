import {useState} from 'react';
import {Alert,Box,Button,Stack,Typography} from '@mui/material';
import {branchScriptFailureSummary, type BranchAttemptDto, type BranchStepEvidenceDto} from '@ponderosa/core';
import {branchRoutePath} from '../../branchesRouting';
import {ChatMessageBody,CopyableCodeBlock} from '../chat/ChatMessages';

export function EvidenceText({text,markdownFallback=false}:{text:string;markdownFallback?:boolean}):JSX.Element {
 let formatted=text,format='text';
 if (/^[{\[]/u.test(text.trimStart())) {
  try {
   JSON.parse(text);
   format='json';
   // Preserve the saved tokens, including large numbers, duplicate keys and string escapes.
   const tokens=text.match(/"(?:\\[\s\S]|[^"\\])*"|[^\s{}\[\],:]+|[{}\[\],:]/gu)??[];
   let depth=0;
   const indent=()=> '\n'+'  '.repeat(Math.min(depth,20));
   formatted=tokens.map((token,index)=>{
    if(token==='{'||token==='['){
     depth++;
     return token+(tokens[index+1]===(token==='{'?'}':']')?'':indent());
    }
    if(token==='}'||token===']'){
     depth--;
     return (tokens[index-1]===(token==='}'?'{':'[')?'':indent())+token;
    }
    if(token===',')return ','+indent();
    return token===':'?': ':token;
   }).join('');
  } catch {
   // Invalid or partial JSON remains readable as recorded text.
  }
 }
 if(markdownFallback&&format==='text')return <ChatMessageBody text={text} collapseLongMessage={false}/>;
 return <CopyableCodeBlock text={formatted} copyValue={text} format={format}/>;
}

function EvidenceDisclosure({label,text}:{label:string;text:string}):JSX.Element {
 const [open,setOpen]=useState(false);
 return <Box component="details" sx={{mt:0.5}} onToggle={event=>setOpen(event.currentTarget.open)}>
  <Typography component="summary" sx={{cursor:'pointer'}}>{label}</Typography>
  {open&&<EvidenceText text={text}/>}
 </Box>;
}

export function attemptReason(attempt?:BranchAttemptDto):string|undefined {
 return attempt?.error || (attempt?.scriptEvidence
  ? branchScriptFailureSummary(attempt.scriptEvidence.code,attempt.scriptEvidence.error)
  : attempt?.result?.output);
}

export function BranchStepEvidence({evidence,hasReadableResult}:{evidence:BranchStepEvidenceDto;hasReadableResult:boolean}):JSX.Element {
 const output=evidence.result?.output??evidence.sealedResult?.result.output;
 const attempts=evidence.attempts;
 const terminalId=evidence.sealedResult?.terminalAttemptId??attempts.at(-1)?.id;
 const terminal=attempts.find(attempt=>attempt.id===terminalId);
 const separateOutput=output&&output!==terminal?.result?.output;
 const {reconciliation,retiredResource,resultRecovery}=evidence;
 return <Stack spacing={1.5} sx={{minWidth:0,overflowWrap:'anywhere'}}>
  {reconciliation&&<Alert severity="warning">
   <Typography fontWeight={650}>Outcome still needs verification</Typography>
   <Typography variant="body2">{reconciliation.lastConfirmed
    ? `Last confirmed action · ${reconciliation.lastConfirmed.action} · ${new Date(reconciliation.lastConfirmed.at).toLocaleString()}`
    : 'Last confirmed action unavailable'}</Typography>
   {reconciliation.precedingResult?<Box>
    <Typography variant="body2">The saved result from {reconciliation.precedingResult.stepLabel} matches this visit’s input. Saved {new Date(reconciliation.precedingResult.sealedAt).toLocaleString()}. Review the result before retrying.</Typography>
    <Button size="small" href={branchRoutePath({tab:'executions',executionId:evidence.step.executionId,stepExecutionId:reconciliation.precedingResult.stepExecutionId})}>Open preceding saved result</Button>
   </Box>:<Typography variant="body2">External record unavailable in saved evidence. Verify the original destination before retrying.</Typography>}
   {reconciliation.childExecutionId&&<Button size="small" href={branchRoutePath({tab:'executions',executionId:reconciliation.childExecutionId})}>Open recorded child Run</Button>}
   {(reconciliation.request||reconciliation.notificationId)&&<Box component="details">
    <Typography component="summary" variant="body2">Recorded references</Typography>
    {reconciliation.request&&<Typography variant="body2">Agent Request {reconciliation.request.id} · {reconciliation.request.state?.replaceAll('_',' ')??'unavailable'}</Typography>}
    {reconciliation.notificationId&&<Typography variant="body2">Notification receipt {reconciliation.notificationId}</Typography>}
   </Box>}
  </Alert>}
  {resultRecovery&&<Box component="section" aria-label="Result recovery">
   <Typography fontWeight={650}>{resultRecovery.kind==='exact_saved_result'?'Exact saved result recovered automatically':'Saved result recovered after review'}</Typography>
   <Box component="details">
    <Typography component="summary" variant="body2">Result receipt</Typography>
    <Typography variant="body2">Original Run {resultRecovery.sourceRunId}</Typography>
    <Typography variant="body2">Agent Request {resultRecovery.requestId}</Typography>
    <Typography variant="body2">Receipt {resultRecovery.receiptId}</Typography>
    <Typography variant="body2">Output SHA-256 {resultRecovery.outputHash}</Typography>
   </Box>
  </Box>}
  {retiredResource&&<Box component="section" aria-label="Retired Agent record">
   <Typography fontWeight={650}>Temporary Agents retired</Typography>
   <Typography variant="body2">{retiredResource.agentIds.length} saved Agent records{retiredResource.retiredAt?` · Retired ${new Date(retiredResource.retiredAt).toLocaleString()}`:''}</Typography>
   <Box component="details">
    <Typography component="summary" variant="body2">Saved resource details</Typography>
    <Typography variant="body2">Template {retiredResource.templateRef}</Typography>
    {retiredResource.agentIds.map(id=><Typography key={id} variant="body2">Agent {id} · Retired</Typography>)}
   </Box>
  </Box>}
  {evidence.input&&<EvidenceDisclosure label="Step Input" text={evidence.input}/>}
  {output&&hasReadableResult&&<EvidenceDisclosure label="Raw Step Output" text={output}/>}
  {separateOutput&&!hasReadableResult&&<Box><Typography fontWeight={600}>Step Output</Typography><EvidenceText text={output}/></Box>}
  {attempts.map(attempt=>{
   const script=attempt.scriptEvidence;
   const attemptOutput=attempt.result?.output;
   const sameAsResult=hasReadableResult&&attempt.id===terminalId&&Boolean(output)&&attemptOutput===output;
   const savedOutput=attempt.id===terminalId?output:undefined;
   const logs=[['Stdout',script?.stdout],['Stderr',script?.stderr]] as const;
   const distinctLogs=logs.filter(([,text],index)=>text&&text!==attemptOutput&&text!==savedOutput&&(!index||text!==logs[0][1]));
   return <Box key={attempt.id} component="section" aria-label={`Attempt ${attempt.number}`} sx={{minWidth:0,borderTop:1,borderColor:'divider',pt:1}}>
    <Typography fontWeight={600}>Attempt {attempt.number} · {attempt.state.replaceAll('_',' ')}{attempt.purpose==='recovery'?' · Recovery Agent':''}</Typography>
    {script&&<Typography variant="body2">{script.runtime??'Node.js'} · Exit code: {script.code??'Not recorded'}</Typography>}
    {attempt.outcome&&<Alert severity="warning">{attempt.outcome.kind}{attempt.outcome.limit?` · ${attempt.outcome.limit}: limit ${attempt.outcome.configured}, attempted ${attempt.outcome.observed}`:''}</Alert>}
    {attempt.error&&<Alert severity="warning" sx={{overflowWrap:'anywhere'}}>{attempt.error}</Alert>}
    {script?.error&&script.error!==attempt.error&&<Alert severity="error">{script.error}</Alert>}
    {attempt.availableAt&&attempt.state==='prepared'&&<Typography variant="caption">Eligible after {new Date(attempt.availableAt).toLocaleString()}</Typography>}
    {attempt.calledBranch&&<Button color="inherit" variant="text" size="small" href={branchRoutePath({branchId:attempt.calledBranch.id,tab:'workflow'})}>{attempt.calledBranch.name}</Button>}
    {attempt.childExecutionId&&<Button color="inherit" variant="text" size="small" href={branchRoutePath({tab:'executions',executionId:attempt.childExecutionId})}>Open Child Run</Button>}
    {Boolean(attemptOutput)&&!sameAsResult&&<Box>
     <Typography variant="body2" fontWeight={600}>Attempt Output</Typography>
     <EvidenceText text={attemptOutput!}/>
    </Box>}
    {distinctLogs.map(([name,text])=><EvidenceDisclosure key={name} label={name} text={text!}/>)}
    {script?.cwd&&<Typography variant="caption" display="block" sx={{overflowWrap:'anywhere'}}>{script.cwd}</Typography>}
   </Box>;
  })}
 </Stack>;
}
