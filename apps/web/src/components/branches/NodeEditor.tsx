import {CopyableCodeBlock} from '../chat/ChatMessages';
import {VariableTextField} from './VariableTextField';
import {AgentStepFields,type AgentSetupRequest} from './AgentStepFields';
import {guidedInsertionRestriction} from './guided-operations';
import {createClientId} from '../../clientId';
import {useEffect,useId,useRef,useState,type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {requestJson} from '../../api/real';
import type {BranchDto} from '@ponderosa/core';
import {Accordion,AccordionDetails,AccordionSummary,Box,Button,Divider,FormControlLabel,MenuItem,Stack,Switch,TextField,Typography} from '@mui/material';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import type {AgentDto,BranchBindings,BranchDefinition,BranchFailurePolicy,BranchStep,ConversationDto,EngineDto} from '@ponderosa/core';
import {conditionOutcomeLabel,makeScript,nodeName,removeWorkflowNode,effectiveStepFailure,setStepFailure,workflowIncoming,isSteeringAgent,type WorkflowNode} from './model';
import {ExecutionControlHelp} from './ExecutionControlHelp';

// UI discoverability only. The existing server validator remains the publication authority.
export function advancedSettingsNeedAttention(node:WorkflowNode,bindings:BranchBindings):boolean {
 return node.kind==='script'&&(!bindings.directories[node.cwdRef]?.trim()||!Number.isSafeInteger(node.timeoutMs)||node.timeoutMs<1||node.timeoutMs>3600000);
}
export function FailureEditor({value,onChange,optional=false,recoveryRef="workflow_recovery",bindings,onBindings,agents,contexts,engines=[],workflowDefault,mode,onMode,destination,showErrors=true,hideSelector=false,selectorHelp}:{selectorHelp?:string;hideSelector?:boolean;workflowDefault?:BranchFailurePolicy;mode?:string;onMode?(mode:string):void;destination?:ReactNode;showErrors?:boolean;value?:BranchFailurePolicy;onChange(value:BranchFailurePolicy|undefined):void;optional?:boolean;recoveryRef?:string;bindings:BranchBindings;onBindings(value:BranchBindings):void;agents:AgentDto[];contexts:ConversationDto[];engines?:EngineDto[]}):JSX.Element{
 const [editing,setEditing]=useState(false);
 const selection=mode??value?.action??'inherit';
 if(optional&&!hideSelector&&selection==='inherit'&&!editing)return <Stack direction="row" flexWrap="wrap" alignItems="center" gap={1}>
  <Typography variant="body2">On failure · {failureBehaviorLabel(workflowDefault??{action:'stop'})} (workflow default)</Typography>
  <Button aria-label="Change failure handling" onClick={()=>setEditing(true)}>Change</Button>
 </Stack>;
 const chatOnly=(agent?:AgentDto)=>engines.some(engine=>engine.id===agent?.activeEngine&&engine.workflowDispatchBlocked);
 const selector=<TextField data-branch-field="failure" select autoFocus={editing} SelectProps={{MenuProps:{transitionDuration:0}}} size="small" label="Failure Handling" value={selection} onChange={e=>{setEditing(false);if(onMode){onMode(e.target.value);return;}onChange(e.target.value==='inherit'?undefined:e.target.value==='retry'?{action:'retry',maxAttempts:3,delayMs:1000}:e.target.value==='recover'?{action:'recover',agentRef:recoveryRef,maxAttempts:1}:{action:e.target.value as 'stop'|'ask_human'})}}>
  {optional&&<MenuItem value="inherit">Use Workflow Default — {failureBehaviorLabel(workflowDefault??{action:'stop'})}</MenuItem>}<MenuItem value="stop">Stop This Path</MenuItem><MenuItem value="retry">Retry Known Failure</MenuItem><MenuItem value="ask_human">Ask Me</MenuItem><MenuItem value="recover">Ask Recovery Agent</MenuItem>
 {destination&&<MenuItem value="goto">Go To Step</MenuItem>}
 </TextField>;
 return <Stack spacing={1.5}>{!hideSelector&&(selectorHelp?
  <ExecutionControlHelp label="Failure Handling" help={selectorHelp}>{selector}</ExecutionControlHelp>
  :selector)}{mode==='goto'?destination:<>{(value?.action==='retry'||value?.action==='recover')&&<TextField data-branch-field="failure.maxAttempts" label={value.action==='retry'?'Maximum Attempts':'Recovery Attempts'} type="number" size="small" inputProps={{min:1,max:100,step:1}} error={showErrors&&(!Number.isSafeInteger(value.maxAttempts)||value.maxAttempts<1||value.maxAttempts>100)} value={value.maxAttempts} onChange={e=>onChange({...value,maxAttempts:Number(e.target.value)})}/>}
 {value?.action==='retry'&&<TextField data-branch-field="failure.delayMs" label="Retry Delay" helperText="Seconds" size="small" type="number" inputProps={{min:0,max:86400,step:.001}} error={showErrors&&(!Number.isSafeInteger(value.delayMs)||value.delayMs<0||value.delayMs>86400000)} value={value.delayMs/1000} onChange={e=>onChange({...value,delayMs:Number(e.target.value)*1000})}/>}
 {value?.action==='recover'&&<TextField data-branch-field="failure.agentRef" select label="Recovery Agent" required error={showErrors&&!bindings.agents[value.agentRef]} size="small" helperText={chatOnly(agents.find(agent=>agent.id===bindings.agents[value.agentRef]))?'Choose a provider that supports workflow steps.':undefined} value={bindings.agents[value.agentRef]??''} onChange={e=>onBindings({...bindings,agents:{...bindings.agents,[value.agentRef]:e.target.value}})}><MenuItem value="">Select An Agent</MenuItem>{agents.map(a=><MenuItem key={a.id} value={a.id} disabled={chatOnly(a)}>{a.title} · {contexts.find(c=>c.id===a.conversationId)?.title??'Unknown Chat'}{chatOnly(a)?' — Chat only':''}</MenuItem>)}</TextField>}
 {value?.action==='retry'&&<FormControlLabel label="Start A Fresh Temporary Chat On Retry" control={<Switch checked={Boolean(value.freshContext)} onChange={(_,freshContext)=>onChange({...value,freshContext})}/>}/>}
 {value?.action==='retry'&&<Typography variant="caption">Up To {value.maxAttempts} Total Attempts, Including The Original Attempt.</Typography>}
 {value?.action==='recover'&&<Typography variant="caption">Successful Recovery Response → Result · Original Task Not Repeated</Typography>}
 </>}
 </Stack>;
}
export function failureBehaviorLabel(policy:BranchFailurePolicy):string{return ({stop:'Stop This Path',retry:'Retry Known Failure',ask_human:'Ask Me',recover:'Ask Recovery Agent'})[policy.action]}
export function StepInputField({input,noResult=false,onChange}:{input?:BranchDefinition['edges'][number]['input'];noResult?:boolean;onChange(value:NonNullable<BranchDefinition['edges'][number]['input']>):void}):JSX.Element{
 return <TextField data-branch-field="input" select label="Text passed to the next step" value={input?.kind??'output'} error={noResult&&input?.kind!=='literal'} helperText={noResult?'This step sends instructions. Choose explicit text or end this path.':undefined} onChange={event=>{if(event.target.value==='literal')onChange({kind:'literal',text:''});else if(!noResult)onChange({kind:'output'});}}>
  <MenuItem value="output" disabled={noResult}>{noResult?'Unavailable — No Agent Result':'This Step’s Output'}</MenuItem><MenuItem value="literal">Explicit Text</MenuItem>
 </TextField>;
}
export function NodeEditor({definition,nodeId,onChange,onRemove,bindings,onBindings,agents,contexts,engines,branchId,onSetup,onProviderSetup,validationRequest=0,validationIssue,retainedTemplates,onDraft,active=true}:{active?:boolean;onDraft(value:{definition?:BranchDefinition;bindings?:BranchBindings}):void;retainedTemplates?:NonNullable<BranchDefinition['templates']>;branchId:string;onSetup(request:AgentSetupRequest):void;onProviderSetup?(button:HTMLElement):void;validationIssue?:import("@ponderosa/core").BranchValidationIssue;validationRequest?:number;definition:BranchDefinition;nodeId:string;onChange(value:BranchDefinition):void;onRemove(id:string):void;bindings:BranchBindings;onBindings(value:BranchBindings):void;agents:AgentDto[];contexts:ConversationDto[];engines:EngineDto[]}):JSX.Element{
 const focusedNode=useRef<string>(),focusedValidation=useRef<{nodeId:string;request:number;issue:typeof validationIssue}>();
 const editor=useRef<HTMLDivElement>(null),[advancedOpen,setAdvancedOpen]=useState(false),[touched,setTouched]=useState(false);
 const routeHeadingId=useId();
 const node=[...definition.steps,...definition.controls].find(node=>node.id===nodeId);
 const condition=node?.kind==='condition';
 useEffect(()=>{
  if(!active)return;
  if(condition){editor.current?.focus({preventScroll:true});return;}
  if(focusedNode.current!==nodeId){focusedNode.current=nodeId;editor.current?.querySelector<HTMLElement>('[data-step-heading]')?.focus({preventScroll:true})}
 },[active,condition,nodeId]);
 const showErrors=touched||validationRequest>0;
 const fieldLabels:Record<string,string>={instructions:'Agent Instructions',target:'Agent',cwdRef:'Working Directory',timeoutMs:'Timeout (Seconds)',source:'Script',branchRef:'Destination Workflow','failure.maxAttempts':'Maximum Attempts','failure.delayMs':'Retry Delay','failure.agentRef':'Recovery Agent',to:'Failure Destination',input:'Explicit Input'};
 useEffect(()=>{if(validationIssue?.section==='advanced'&&!validationIssue.edgeId)setAdvancedOpen(true)},[validationIssue]);
 useEffect(()=>{
  if(!active||!validationRequest&&!validationIssue||validationIssue?.section==='agent_setup'||
   validationIssue?.section==='advanced'&&!validationIssue.edgeId&&!advancedOpen)return;
  const previous=focusedValidation.current;
  if(previous?.nodeId===nodeId&&previous.request===validationRequest&&previous.issue===validationIssue)return;
  focusedValidation.current={nodeId,request:validationRequest,issue:validationIssue};
  const edgeField=validationIssue?.edgeId?Array.from(editor.current?.querySelectorAll<HTMLElement>('[data-edge-id]')??[])
   .find(element=>element.dataset.edgeId===validationIssue.edgeId&&element.dataset.branchSection===validationIssue.section):undefined;
  if(edgeField instanceof HTMLDetailsElement)edgeField.open=true;
  const edgeControls=Array.from(edgeField?.querySelectorAll<HTMLElement>('[data-branch-field]')??[]).filter(element=>element.dataset.branchField===validationIssue?.field);
  const edgeControl=edgeControls.find(element=>element.querySelector('textarea'))??edgeControls[0];
  const edgeInput=(edgeControl??edgeField)?.querySelector<HTMLElement>('[role="combobox"], textarea, input:not([aria-hidden])');
  const label=validationIssue?.field?fieldLabels[validationIssue.field]:undefined;
  const matching=label?Array.from(editor.current?.querySelectorAll<HTMLLabelElement>('label')??[]).find(element=>element.textContent?.replace(/\s*\*$/,'')===label):undefined;
  const named=matching?.htmlFor?editor.current?.querySelector<HTMLElement>('[id="'+CSS.escape(matching.htmlFor)+'"]'):undefined;
  const invalid=editor.current?.querySelector<HTMLElement>('[aria-invalid="true"], :invalid');
  const field=edgeInput??named??invalid?.closest('.MuiFormControl-root')?.querySelector<HTMLElement>('input:not([aria-hidden]), textarea, [role="combobox"]');
  field?.focus();
  field?.scrollIntoView({block:'center'});
 },[active,validationRequest,nodeId,validationIssue,advancedOpen]);
 const branchChoices=useQuery({queryKey:['branch-call-options'],queryFn:()=>requestJson<BranchDto[]>('/api/branches'),enabled:definition.steps.some(node=>node.id===nodeId&&node.kind==='branch_call')});
 if(!node)return <Typography color="text.secondary">Select a step to edit it.</Typography>;
 const steering=isSteeringAgent(node);
 const update=(next:WorkflowNode)=>onChange({...definition,steps:definition.steps.map(n=>n.id===node.id?next as BranchStep:n),controls:definition.controls.map(n=>n.id===node.id?next as typeof n:n)});
 const nodes=[...definition.steps,...definition.controls];
 const route=(outcome:BranchDefinition['edges'][number]['on'],destination:string)=>{const existing=definition.edges.find(e=>e.from===node.id&&e.on===outcome);onChange({...definition,...(node.kind==='condition'&&outcome==='failure'?{controls:definition.controls.map(c=>c.id===node.id?{...node,otherwise:destination}:c)}:{}),edges:[...definition.edges.filter(e=>e!==existing),...(destination?[{...existing,id:existing?.id??'edge_'+createClientId(),from:node.id,to:destination,on:outcome,...(steering&&!existing?{input:{kind:'literal' as const,text:''}}:{})}]:[])]})};
 const mapOwner=definition.controls.find(control=>control.kind==='map'&&control.workerId===node.id);
 const routes=mapOwner||node.kind==='fork'||node.kind==='map'||node.kind==='route'?[]:node.kind==='condition'?['selected','failure'] as const:node.kind==='branch_call'?['success','failure','canceled'] as const:node.kind==='human_gate'?['approved','rejected'] as const:node.kind==='join'?['success','failure'] as const:['success','failure'] as const;

 const incoming=workflowIncoming(definition,node.id);
 const receivedFrom=incoming.length?incoming.map(source=><Typography key={source.id} variant="body2">{source.label}{source.custom?' · Custom Input':''}</Typography>):<Typography variant="body2">No Incoming Connection</Typography>;
 const outgoing=definition.edges.filter(edge=>edge.from===node.id);
 const failureEdge=outgoing.find(edge=>edge.on==='failure');
 const connectionOptions=(edge:BranchDefinition['edges'][number])=><Box component="details" data-branch-section="advanced" data-edge-id={edge.id}>
  <Box component="summary" sx={{cursor:'pointer',minHeight:44,py:1}}>Connection options</Box>
  <Stack spacing={1}>
   <StepInputField input={edge.input} noResult={steering} onChange={input=>onChange({...definition,edges:definition.edges.map(item=>item.id===edge.id?{...item,input}:item)})}/>
   {edge.input?.kind==='literal'&&<VariableTextField parameters={definition.parameters} data-branch-field="input" multiline label="Explicit Input"
    helperText={nodes.some(next=>next.id===edge.to&&next.kind==='action'&&next.action==='notify')?'This is the text the Notification sends.':undefined}
    value={edge.input.text}
    onValueChange={text=>onChange({...definition,edges:definition.edges.map(item=>item.id===edge.id?{...item,input:{kind:'literal',text}}:item)})}/>}
   <FormControlLabel data-branch-field="loop" label="Loop back" control={<Switch checked={Boolean(edge.loop)} onChange={(_,loop)=>onChange({...definition,edges:definition.edges.map(item=>item.id===edge.id?{...item,loop}:item)})}/>}/>
  </Stack>
 </Box>;
 const destinations=routes.filter(outcome=>node.kind!=='agent'||outcome!=='failure').map(outcome=>{
  const edge=outgoing.find(edge=>edge.on===outcome);
  const headingId=routeHeadingId+'-'+outcome;
  const heading=node.kind==='condition'?(outcome==='selected'?'If it matches':'Otherwise'):undefined;
  const configured=node.kind==='condition'?conditionOutcomeLabel(node,outcome):undefined;
  const picker=<TextField key={outcome} data-branch-section="connections" data-edge-id={edge?.id} select size="small"
   label={heading?undefined:outcome==='success'?(steering?'After Instruction Delivery':'Next Step'):`After ${outcome}`}
   SelectProps={{displayEmpty:true,...(heading?{labelId:headingId}:{})}} InputLabelProps={{shrink:true}}
   sx={heading?{'& .MuiInputBase-root .MuiSelect-select':{whiteSpace:'normal',overflowWrap:'anywhere',textOverflow:'clip'}}:undefined}
   value={edge?.to??''} onChange={e=>route(outcome,e.target.value)}>
    <MenuItem value="">End This Path</MenuItem>
    {nodes.map(n=><MenuItem key={n.id} value={n.id} sx={heading?{whiteSpace:'normal',overflowWrap:'anywhere',display:'block'}:undefined}>{nodeName(n)}</MenuItem>)}
  </TextField>;
  return <Stack key={outcome} spacing={.5}>
   {heading&&<Typography component="h4" id={headingId} variant="body2" fontWeight={600}>{heading}{configured?` · ${configured}`:''}</Typography>}
   {picker}
   {edge&&connectionOptions(edge)}
  </Stack>;
 });
 const advancedFailure=node.kind!=='agent'&&('failure'in node||definition.steps.some(step=>step.id===node.id));
 const removal=node.kind==='fork'||node.kind==='join'||node.kind==='map'?undefined:removeWorkflowNode(definition,node.id);
 return <Stack ref={editor} tabIndex={condition?-1:undefined} onBlurCapture={()=>setTouched(true)} spacing={2} sx={{minWidth:0}}>
  {!condition&&<Typography tabIndex={-1} data-step-heading variant="subtitle2">Task</Typography>}
  <TextField label="Name" size="small" value={node.label??node.id} onChange={e=>update({...node,label:e.target.value})}/>
  {mapOwner&&definition.steps.some(step=>step.id===node.id)&&<TextField select label="For Each Worker Type" size="small" value={node.kind} onChange={e=>{const kind=e.target.value;const replacement:BranchStep=kind==='script'?{...makeScript(node.id),label:node.label}:kind==='branch_call'?{id:node.id,label:node.label,kind:'branch_call',branchRef:node.id}:{id:node.id,label:node.label,kind:'agent',target:{kind:'persistent_agent',ref:node.id},instructions:''};update(replacement)}}><MenuItem value="agent">Agent</MenuItem><MenuItem value="script">Script</MenuItem><MenuItem value="branch_call">Run Branch</MenuItem></TextField>}
  {node.kind==='branch_call'&&<><TextField select label="Destination Workflow" required error={showErrors&&!bindings.branches?.[node.branchRef]} value={bindings.branches?.[node.branchRef]??''} onChange={e=>onBindings({...bindings,branches:{...bindings.branches,[node.branchRef]:e.target.value}})}><MenuItem value="">Choose A Branch</MenuItem>{branchChoices.data?.map(b=><MenuItem key={b.id} value={b.id}>{b.name}</MenuItem>)}</TextField><TextField select label="If The Child Is Canceled" value={node.canceled??'ask_human'} onChange={e=>update({...node,canceled:e.target.value as 'retry'|'ask_human'|'terminate'})}><MenuItem value="ask_human">Ask Me</MenuItem><MenuItem value="retry">Use Retry Policy</MenuItem><MenuItem value="terminate">End This Path</MenuItem></TextField></>}
  {node.kind==='script'&&<TextField label="Script" required error={showErrors&&!node.source.trim()} multiline minRows={7} value={node.source} onChange={e=>update({...node,source:e.target.value})} slotProps={{input:{sx:{fontFamily:'monospace',fontSize:12}}}}/>}
  {node.kind==='agent'&&<AgentStepFields retainedTemplates={retainedTemplates} branchId={branchId} node={node} definition={definition} bindings={bindings} onDefinition={onChange} onDraft={onDraft} agents={agents} contexts={contexts} engines={engines} validationRequest={validationRequest} validationIssue={validationIssue} onSetup={onSetup} onProviderSetup={onProviderSetup}/>}
  {node.kind==='human_gate'&&<><VariableTextField parameters={definition.parameters} label="Review Prompt" required error={showErrors&&!node.prompt.trim()} multiline minRows={3} value={node.prompt} onValueChange={prompt=>update({...node,prompt})}/><FormControlLabel control={<Switch checked={node.editable} onChange={(_,checked)=>update({...node,editable:checked})}/>} label="Allow Editing The Proposed Result"/><TextField label="Choices (One Per Line, Optional)" multiline minRows={2} value={node.choices?.join('\n')??''} onChange={e=>update({...node,choices:e.target.value?e.target.value.split('\n'):undefined})}/></>}
  {node.kind==='condition'&&<Stack component="section" aria-label="Check" spacing={1}>
   <Typography component="h3" variant="subtitle2">Check</Typography>
   <Box><Typography variant="caption" color="text.secondary">Receives from</Typography>{receivedFrom}</Box>
   <Typography variant="body2">Equals</Typography>
   <VariableTextField parameters={definition.parameters} label="Comparison value" multiline value={node.predicate.equals}
    onValueChange={equals=>update({...node,predicate:{...node.predicate,equals}})}/>
  </Stack>}
  {node.kind==='route'&&<><Typography variant="body2">Unknown route names follow Otherwise and are recorded.</Typography>{definition.edges.filter(edge=>edge.from===node.id&&edge.on==='selected').map((edge,index,routes)=><Stack key={edge.id} gap={1}>
   <Stack direction="row" gap={1} alignItems="center">
    <TextField label="Route Name" size="small" fullWidth value={edge.choice??''} onChange={e=>onChange({...definition,edges:definition.edges.map(item=>item.id===edge.id?{...item,choice:e.target.value}:item)})}/>
    <Button color="error" sx={{flexShrink:0,whiteSpace:'nowrap'}} aria-label={`Remove route ${edge.choice||index+1}`} disabled={routes.length===1} onClick={()=>onChange({...definition,edges:definition.edges.filter(item=>item.id!==edge.id)})}>Remove</Button>
   </Stack>
   <TextField select label="Go To" size="small" value={edge.to}
    SelectProps={{renderValue:value=>{
     const destination=nodes.find(item=>item.id===value);
     const label=destination?nodeName(destination):String(value);
     return <span title={label}>{label}</span>;
    }}}
    onChange={e=>onChange({...definition,edges:definition.edges.map(item=>item.id===edge.id?{...item,to:e.target.value}:item)})}>
    {nodes.filter(n=>n.id!==node.id).map(n=><MenuItem key={n.id} value={n.id} sx={{whiteSpace:'normal',overflowWrap:'anywhere',display:'block'}}>{nodeName(n)}</MenuItem>)}
   </TextField>
  </Stack>)}<Button onClick={()=>{const id='edge_'+createClientId();onChange({...definition,edges:[...definition.edges,{id,from:node.id,to:definition.steps[0]!.id,on:'selected',choice:'New Route'}]})}}>Add Route</Button><TextField select label="Otherwise / Invalid Choice" value={node.otherwise} onChange={e=>onChange({...definition,controls:definition.controls.map(control=>control.id===node.id?{...node,otherwise:e.target.value}:control),edges:definition.edges.map(edge=>edge.from===node.id&&edge.on==='failure'?{...edge,to:e.target.value}:edge)})}>{nodes.filter(n=>n.id!==node.id).map(n=><MenuItem key={n.id} value={n.id}>{nodeName(n)}</MenuItem>)}</TextField></>}
  {node.kind==='map'&&<><Stack spacing={0.25}><Typography variant="body2">Worker for each previous-result item: “{nodeName(nodes.find(n=>n.id===node.workerId)??node)}”</Typography><Typography variant="body2">Items are sealed before work starts</Typography><Typography variant="body2">Configure the Agent, Script or Branch Call on the worker card</Typography></Stack><TextField select label="Items From Previous Result" value={node.source} onChange={e=>update({...node,source:e.target.value as typeof node.source})}><MenuItem value="interpret">Interpret A Bulleted List Or JSON List</MenuItem><MenuItem value="list">Explicit JSON List</MenuItem><MenuItem value="lines">One Item Per Line</MenuItem></TextField><TextField type="number" label="Maximum Items" value={node.maxItems} onChange={e=>update({...node,maxItems:Number(e.target.value)})}/><TextField type="number" label="Concurrent Items" value={node.maxConcurrentItems} onChange={e=>update({...node,maxConcurrentItems:Number(e.target.value)})}/><Typography variant="caption">Raise the workflow path, Step and traversal limits too when running a large Map.</Typography></>}
  {node.kind==='join'&&<>
   <TextField select label="Continue After" size="small" value={node.mode} onChange={e=>{const mode=e.target.value as typeof node.mode;update({...node,mode,quorum:mode==='quorum'?1:undefined})}}><MenuItem value="all">All Selected Paths Succeed</MenuItem><MenuItem value="any">Any Path Succeeds</MenuItem><MenuItem value="quorum">A Number Of Paths Succeed</MenuItem></TextField>
   {node.mode==='quorum'&&<TextField type="number" label="Required Successes" size="small" value={node.quorum??1} onChange={e=>update({...node,quorum:Number(e.target.value)})}/>}
   <TextField select label="If The Required Number Cannot Succeed" size="small" value={node.onUnmet??'fail'} onChange={e=>update({...node,onUnmet:e.target.value as 'fail'|'continue'})}><MenuItem value="fail">Fail This Join</MenuItem><MenuItem value="continue">Wait For All And Continue With Successful Results</MenuItem></TextField>
   <TextField select label="Remaining Paths" size="small" value={node.remainder} onChange={e=>update({...node,remainder:e.target.value as 'finish'|'cancel'})}><MenuItem value="finish">Let Them Finish</MenuItem><MenuItem value="cancel">Cancel And Drain Them</MenuItem></TextField>
   {definition.controls.find(c=>c.id===node.forkId)?.kind==='map'?<Typography variant="caption">Map results · item order · individual results retained in execution</Typography>:<><Typography variant="caption">Combined Result Order</Typography>{node.inputOrder.map((id,index)=><Stack key={id} direction="row" alignItems="center"><Typography sx={{flex:1}} variant="body2">{nodeName(nodes.find(n=>n.id===definition.edges.find(e=>e.id===id)?.to)??node)}</Typography><Button size="small" disabled={!index} onClick={()=>{const order=[...node.inputOrder];[order[index-1],order[index]]=[order[index]!,order[index-1]!];update({...node,inputOrder:order})}}>Move Up</Button></Stack>)}</>}
  </>}
  {node.kind==='fork'&&<><Typography variant="body2">Each path runs independently and returns to the paired join.</Typography><Button onClick={()=>{const id='path_'+createClientId(),edge=id+'_start';onChange({...definition,steps:[...definition.steps,makeScript(id)],edges:[...definition.edges,{id:edge,from:node.id,to:id,on:'selected'},{id:id+'_end',from:id,to:node.joinId,on:'success'}],controls:definition.controls.map(c=>c.id===node.joinId&&c.kind==='join'?{...c,inputOrder:[...c.inputOrder,edge]}:c)})}}>Add Parallel Path</Button></>}
  {node.kind==='branch_call'&&bindings.branches?.[node.branchRef]&&<Button color="inherit" variant="text" href={`/branches?branch=${encodeURIComponent(bindings.branches[node.branchRef]!)}`}>Open Called Branch</Button>}
  <Divider/>
  {!condition&&<Typography variant="subtitle2">What Happens Next</Typography>}
  {[...new Set(definition.edges.filter(edge=>edge.from===node.id).map(edge=>guidedInsertionRestriction(definition,{kind:'edge',edgeId:edge.id})).filter(Boolean))].map(reason=><Typography key={reason} variant="body2" color="text.secondary" role="note">{reason}</Typography>)}
  {!condition&&<Box><Typography variant="caption">Receives From</Typography>{receivedFrom}</Box>}
  {mapOwner?.kind==='map'&&<Typography variant="body2">Each item continues to {nodeName(nodes.find(candidate=>candidate.id===mapOwner.joinId)??mapOwner)}.</Typography>}
  {condition?<Stack component="section" aria-label="Send to" spacing={1}>
   <Typography component="h3" variant="subtitle2">Send to</Typography>
   {destinations}
  </Stack>:destinations}
  {!routes.length&&outgoing.map(edge=><Stack key={edge.id} spacing={.5}>
   <Typography variant="body2">{edge.choice??'Connection'} → {nodeName(nodes.find(candidate=>candidate.id===edge.to)??{id:edge.to} as WorkflowNode)}</Typography>
   {connectionOptions(edge)}
  </Stack>)}
  {node.kind==='agent'&&<Stack component="section" aria-label="Failure Handling" spacing={1.5}><FailureEditor value={node.failure} optional workflowDefault={definition.policy.failure} mode={effectiveStepFailure(definition,node)} showErrors={showErrors} recoveryRef={node.id+'_recovery'} bindings={bindings} onBindings={onBindings} agents={agents} contexts={contexts} engines={engines} onChange={failure=>update({...node,failure})} onMode={mode=>{
   if(mode==='goto'){if(!failureEdge)onChange({...definition,edges:[...definition.edges,{id:'edge_'+createClientId(),from:node.id,to:'',on:'failure'}]});return;}
   onChange(setStepFailure(definition,node.id,mode==='inherit'?undefined:mode==='retry'?{action:'retry',maxAttempts:3,delayMs:1000}:mode==='recover'?{action:'recover',agentRef:node.id+'_recovery',maxAttempts:1}:{action:mode as 'stop'|'ask_human'}));
  }} destination={!mapOwner?<Stack spacing={.5}><TextField data-branch-section="connections" data-edge-id={failureEdge?.id} select required label="Failure Destination" size="small" error={showErrors&&!failureEdge?.to} value={failureEdge?.to??''} onChange={event=>onChange({...definition,edges:definition.edges.map(edge=>edge.from===node.id&&edge.on==='failure'?{...edge,to:event.target.value}:edge)})}><MenuItem value="">Choose A Step</MenuItem>{nodes.map(candidate=><MenuItem key={candidate.id} value={candidate.id}>{nodeName(candidate)}</MenuItem>)}</TextField>{failureEdge?.to&&connectionOptions(failureEdge)}</Stack>:undefined}/>{effectiveStepFailure(definition,node)==='goto'&&validationIssue?.field?.startsWith('failure.')&&<Stack spacing={1}><Typography variant="caption">The Retained Inactive Policy Also Requires Correction Before Publication.</Typography><FailureEditor hideSelector value={node.failure} onChange={failure=>update({...node,failure})} bindings={bindings} onBindings={onBindings} agents={agents} contexts={contexts} engines={engines}/></Stack>}</Stack>}
  {(node.kind==='condition'||node.kind==='script'||advancedFailure)&&<Accordion disableGutters expanded={advancedOpen||showErrors&&advancedSettingsNeedAttention(node,bindings)} onChange={(_,open)=>setAdvancedOpen(open)}><AccordionSummary expandIcon={<ExpandMoreIcon/>}>Advanced</AccordionSummary><AccordionDetails><Stack spacing={2}>
   {node.kind==='condition'&&<>
    <TextField label="If it matches label" size="small" value={node.matchLabel??''}
     slotProps={{htmlInput:{maxLength:240}}} onChange={e=>update({...node,matchLabel:e.target.value||undefined})}/>
    <TextField label="Otherwise label" size="small" value={node.otherwiseLabel??''}
     slotProps={{htmlInput:{maxLength:240}}} onChange={e=>update({...node,otherwiseLabel:e.target.value||undefined})}/>
   </>}
   {node.kind==='script'&&<Box>
    <Typography variant="body2" color="text.secondary">The script reads input from stdin, writes its result to stdout, and reports diagnostics on stderr. Workflow variables are available as JSON. Working Directory can use a folder variable.</Typography>
    <CopyableCodeBlock format="text" text={"const { report_title = 'Weekly team update' } = JSON.parse(process.env.PONDEROSA_PARAMETERS ?? '{}');\nprocess.stdout.write(report_title);"} />
   </Box>}
   {node.kind==='script'&&<><TextField label="Timeout (Seconds)" type="number" size="small" inputProps={{min:.001,max:3600,step:.001}} error={!Number.isSafeInteger(node.timeoutMs)||node.timeoutMs<1||node.timeoutMs>3600000} value={node.timeoutMs/1000} onChange={e=>update({...node,timeoutMs:Number(e.target.value)*1000})}/><VariableTextField parameters={definition.parameters} label="Working Directory" size="small" required error={showErrors&&!bindings.directories[node.cwdRef]?.trim()} helperText={!bindings.directories[node.cwdRef]?.trim()?'Required. Choose a directory or use "." for the Engine’s current working directory.':undefined} value={bindings.directories[node.cwdRef]??''} onValueChange={directory=>onBindings({...bindings,directories:{...bindings.directories,[node.cwdRef]:directory}})}/></>}
   {advancedFailure&&<FailureEditor value={(node as BranchStep).failure} onChange={failure=>update({...node,failure} as BranchStep)} optional workflowDefault={definition.policy.failure} recoveryRef={node.id+"_recovery"} bindings={bindings} onBindings={onBindings} agents={agents} contexts={contexts} engines={engines}/>}
  </Stack></AccordionDetails></Accordion>}
  {node.kind!=='fork'&&node.kind!=='join'&&node.kind!=='map'&&<><Button color="error" disabled={!removal?.ok} aria-describedby={!removal?.ok?'remove-step-requirement':undefined} onClick={()=>onRemove(node.id)}>Remove Step</Button>{removal&&!removal.ok&&<Typography id="remove-step-requirement" variant="caption" color="text.secondary">{removal.reason}</Typography>}</>}
 </Stack>;
}
