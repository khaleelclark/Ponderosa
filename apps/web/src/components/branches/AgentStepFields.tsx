import {VariableTextField} from './VariableTextField';
import {branchRoutePath} from '../../branchesRouting';
import {isUnmodifiedPrimaryClick} from '../../nativeNavigation';
import {effortLabel} from '../ComposerRuntimeSelector';
import {normalizeResetPages} from '../../collections';
import {useEffect,useId,useRef,useState} from 'react';
import {useInfiniteQuery,useQuery} from '@tanstack/react-query';
import {Accordion,AccordionDetails,AccordionSummary,Alert,Autocomplete,Box,Button,CircularProgress,FormControl,FormControlLabel,FormLabel,MenuItem,Radio,RadioGroup,Stack,TextField,Typography} from '@mui/material';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import type {AgentDto,BranchAgentChoiceDto,AgentPortablePackageDto,BranchBindings,BranchDefinition,BranchStep,ConversationDto,EngineDto} from '@ponderosa/core';
import {realApi,requestCollectionPage} from '../../api/real';
import {createClientId} from '../../clientId';
import {effortOptionsForModel,modelSelectionIsCompatible,engineIsAvailable,engineUnavailableReason,runtimeControlState} from '../../conversationEngine';
import {changeAgentTarget,selectTemporaryAgent,changeAgentJobHandling,type AgentJobHandling} from './model';
export type AgentSetupRequest={kind:'agent'|'organization'|'edit';nodeId:string;target:Extract<BranchStep,{kind:'agent'}>['target'];agent?:AgentDto;chatId?:string};
type Choice={id:string;label:string;kind:Extract<BranchStep,{kind:'agent'}>['target']['kind']|'new_agent'|'new_organization';agent?:AgentDto&Partial<BranchAgentChoiceDto>};
const agentStepModes = [
 ['task','Give the Agent a task','Continue when this task’s result is ready.'],
 ['queue','Wait for a separate run','Let the Agent finish its current work, then start this task and wait for its result.'],
 ['steer','Send instructions and continue','The workflow sends your instructions to the Agent and continues once they’re received.'],
 ['copy','Use a temporary Agent copy','Use this Agent’s context in a fresh workspace and wait for the copy’s result.'],
] as const;

export function AgentJobHandlingField({value='task',instructionsUnavailable,onChange}:{value?:AgentJobHandling;instructionsUnavailable?:string;onChange(value:AgentJobHandling):void}):JSX.Element {
 const id=useId();
 return <FormControl component="fieldset" data-branch-field="jobHandling">
  <FormLabel component="legend" id={id}>How this step runs</FormLabel>
  <RadioGroup aria-labelledby={id} value={value} onChange={(_,mode)=>onChange(mode as AgentJobHandling)}>
   {agentStepModes.map(([mode,label,description])=>{
    const unavailable=mode==='steer'?instructionsUnavailable:undefined;
    const detail=id+'-'+mode;
    return <Stack key={mode} sx={{py:.75,borderBottom:1,borderColor:'divider'}}>
     <FormControlLabel disabled={Boolean(unavailable)} value={mode} label={label} control={<Radio size="small" inputProps={{'aria-describedby':detail}}/>}
      sx={{m:0,minHeight:44,alignItems:'center','& .MuiRadio-root':{flexShrink:0}}}/>
     <Typography id={detail} variant="body2" color="text.secondary" sx={{pl:5}}>
      {description}{unavailable&&<Typography component="span" display="block" variant="body2" color={value===mode?'error.main':'text.secondary'}>{unavailable}</Typography>}
      {mode==='copy'&&value===mode&&<Typography component="span" display="block" variant="body2">
       The copy can carry Agent history and artifacts. Working-folder files stay with the original. Review the options for copying Memory or writing findings back before it runs.
      </Typography>}
     </Typography>
    </Stack>;
   })}
  </RadioGroup>
 </FormControl>;
}
/** One scoped picker; creation is owned above the responsive editor so switching surfaces cannot lose it. */
export function AgentStepFields({branchId,node,definition,bindings,onDefinition,agents,contexts,engines,validationRequest,validationIssue,onSetup,onProviderSetup,retainedTemplates={},onDraft}:{onDraft(value:{definition?:BranchDefinition;bindings?:BranchBindings}):void;retainedTemplates?:NonNullable<BranchDefinition['templates']>;branchId:string;node:Extract<BranchStep,{kind:'agent'}>;definition:BranchDefinition;bindings:BranchBindings;onDefinition(value:BranchDefinition):void;agents:AgentDto[];contexts:ConversationDto[];engines:EngineDto[];validationIssue?:import("@ponderosa/core").BranchValidationIssue;validationRequest:number;onSetup(request:AgentSetupRequest):void;onProviderSetup?(button:HTMLElement):void}):JSX.Element {
 const setup=useRef<HTMLDivElement>(null);
 useEffect(()=>{if(validationIssue?.section!=='agent_setup')return;const member=Array.from(setup.current?.querySelectorAll<HTMLElement>('[data-template-member]')??[]).find(element=>element.dataset.templateMember===validationIssue.templateMemberRef)??setup.current;const field=Array.from(member?.querySelectorAll<HTMLElement>('[data-branch-field]')??[]).find(element=>element.dataset.branchField===validationIssue.field);const invalid=member?.querySelector<HTMLElement>('[aria-invalid="true"], :invalid');const input=field?.querySelector<HTMLElement>('input:not([aria-hidden]), textarea, [role="combobox"]')??invalid??member?.querySelector<HTMLElement>('input:not([aria-hidden]), textarea, [role="combobox"]');input?.focus();input?.scrollIntoView({block:'center'})},[validationIssue,validationRequest]);
 const [aiOpen,setAiOpen]=useState<Record<string,boolean>>({});
 const [open,setOpen]=useState(false),[search,setSearch]=useState(''),[touched,setTouched]=useState(false);
 const pages=useInfiniteQuery({queryKey:['branch-agents',branchId,'picker',search.trim()],initialPageParam:undefined as string|undefined,queryFn:({pageParam})=>requestCollectionPage<BranchAgentChoiceDto>(`/api/branches/${branchId}/agents?limit=100&search=${encodeURIComponent(search.trim())}${pageParam?'&cursor='+encodeURIComponent(pageParam):''}`),getNextPageParam:last=>last.hasMore?last.cursor:undefined,enabled:open&&Boolean(branchId),select:normalizeResetPages});
 const selectedId='ref'in node.target?bindings.agents[node.target.ref]:undefined;
 const selected=useQuery({queryKey:['branch-step-agent',selectedId],queryFn:()=>realApi.getAgent(selectedId!,1),enabled:Boolean(selectedId),retry:false});
 const current=agents.find(agent=>agent.id===selectedId)??selected.data?.agent;
 const rows:Array<AgentDto&Partial<BranchAgentChoiceDto>>=Array.from(new Map([...(current?[current]:[]),...(pages.data?.pages.flatMap(page=>page.items)??agents)].map(agent=>[agent.id,agent])).values());
 const choices:Choice[]=rows.flatMap(agent=>[{id:`persistent_agent:${agent.id}`,label:agent.title,kind:'persistent_agent' as const,agent},...(agent.hasTeam||node.target.kind==='persistent_organization'&&agent.id===selectedId?[{id:`persistent_organization:${agent.id}`,label:`${agent.title} · Organization`,kind:'persistent_organization' as const,agent}]:[])]);
 choices.push({id:'new_agent',label:'New Agent…',kind:'new_agent'},{id:'new_organization',label:'New Organization…',kind:'new_organization'},{id:'ephemeral_agent',label:'Temporary Agent',kind:'ephemeral_agent'},{id:'ephemeral_organization',label:'Temporary Organization',kind:'ephemeral_organization'});
 const value=choices.find(choice=>choice.id===('ref'in node.target?`${node.target.kind}:${selectedId}`:node.target.kind))??(selectedId?{id:`${node.target.kind}:${selectedId}`,label:selected.isPending?'Loading Agent…':'Unavailable Agent',kind:node.target.kind}:null);
 const update=(next:typeof node)=>onDefinition({...definition,steps:definition.steps.map(step=>step.id===node.id?next:step)});
 const template='templateRef'in node.target?definition.templates?.[node.target.templateRef]:undefined;
 const setTemplate=(next:AgentPortablePackageDto)=>{if('templateRef'in node.target)onDefinition({...definition,templates:{...definition.templates,[node.target.templateRef]:next}})};
 const showErrors=touched||validationRequest>0;
 const available=(engine:EngineDto|undefined)=>engineIsAvailable(engine)&&!engine?.workflowDispatchBlocked;
 const chatOnly=(agent?:AgentDto)=>engines.some(engine=>engine.id===agent?.activeEngine&&engine.workflowDispatchBlocked);
 const ready=engines.some(available),assigned=current&&engines.find(engine=>engine.id===current.activeEngine);
 const instructionsUnavailable=node.requireUserCommunication?'This step requires an Agent reply.':node.stateWrites?.length?'This step writes workflow state.':definition.edges.some(edge=>edge.from===node.id&&edge.input?.kind!=='literal')?'A following step uses this step’s result. Change the connection’s input to explicit text to use this option.':undefined;
 const providerNote=assigned?(`${assigned.displayName} · ${assigned.workflowDispatchBlocked?'Chat only. Choose another Agent for this step.':engineUnavailableReason(assigned)??'Ready'}`):ready?'Agent steps require a configured AI provider.':engines.length?`Agent steps require an available AI provider. ${engines.map(engine=>`${engine.displayName}: ${engine.workflowDispatchBlocked?'Chat only':engineUnavailableReason(engine)}`).join(' · ')}`:'Agent steps require an installed, signed-in AI provider.';

 return <>
  <Autocomplete data-branch-field="target" options={choices} value={value} open={open} onOpen={()=>setOpen(true)} onClose={()=>{setOpen(false);setSearch('');setTouched(true)}} getOptionLabel={choice=>choice.label} getOptionKey={choice=>choice.id} getOptionDisabled={choice=>chatOnly(choice.agent)} isOptionEqualToValue={(a,b)=>a.id===b.id} filterOptions={options=>options} inputValue={open?search:value?.label??''} onInputChange={(_event,text,reason)=>{if(reason==='input')setSearch(text)}} loading={pages.isFetching} disableClearable={Boolean(value)}
   onChange={(_event,choice)=>{if(!choice)return;if(choice.kind==='new_agent'||choice.kind==='new_organization'){onSetup({kind:choice.kind==='new_agent'?'agent':'organization',nodeId:node.id,target:node.target,chatId:current?.conversationId});return;}if(choice.kind==='ephemeral_agent'||choice.kind==='ephemeral_organization'){onDraft({definition:selectTemporaryAgent(definition,node,choice.kind==='ephemeral_organization',retainedTemplates),...(!bindings.engines?.default?{bindings:{...bindings,engines:{...bindings.engines,default:engines.find(available)?.id??''}}}:{})})}else if(choice.agent){onDraft({definition:changeAgentTarget(definition,node,{kind:choice.kind as 'persistent_agent'|'persistent_organization',ref:node.id}),bindings:{...bindings,agents:{...bindings.agents,[node.id]:choice.agent.id}}})}}}
   onHighlightChange={(_event,choice,reason)=>{if(reason==='keyboard'&&choice?.agent?.id===rows.at(-1)?.id&&pages.hasNextPage&&!pages.isFetching&&!pages.error)void pages.fetchNextPage()}}
   slotProps={{listbox:{onScroll:event=>{const list=event.currentTarget;if(list.scrollHeight-list.scrollTop-list.clientHeight<32&&pages.hasNextPage&&!pages.isFetching&&!pages.error)void pages.fetchNextPage()}}}}
   renderOption={({key,...props},choice)=><Box component="li" key={key} {...props}><Box sx={{minWidth:0}}><Typography sx={{overflowWrap:'anywhere'}}>{choice.label}{chatOnly(choice.agent)?' — Chat only':''}</Typography>{choice.agent&&<Typography variant="caption" color="text.secondary">{choice.agent.chatTitle??contexts.find(chat=>chat.id===choice.agent!.conversationId)?.title??'Branch Chat'}{choice.agent.managerAgentId?` · Reports To ${choice.agent.managerTitle??rows.find(agent=>agent.id===choice.agent!.managerAgentId)?.title??'Organization Lead'}`:''}</Typography>}</Box></Box>}
   renderInput={params=><TextField {...params} size="small" label="Agent" required error={showErrors&&'ref'in node.target&&!selectedId} helperText={showErrors&&'ref'in node.target&&!selectedId?'Choose an Agent':undefined} placeholder="Search Agents And Organizations" slotProps={{htmlInput:{...params.inputProps,maxLength:200}}} InputProps={{...params.InputProps,endAdornment:<>{pages.isFetching&&<CircularProgress size={16} aria-label="Loading Agents"/>}{params.InputProps.endAdornment}</>}}/>}/>
  <Stack spacing={.5} alignItems="flex-start">
   <Typography variant="body2" color="text.secondary">{providerNote}</Typography>
   <Stack direction="row" gap={1} useFlexGap flexWrap="wrap">
    {onProviderSetup&&<Button size="small" href={branchRoutePath({branchId,tab:'workflow',global:'providers'})} onClick={event=>{if(isUnmodifiedPrimaryClick(event)){event.preventDefault();onProviderSetup(event.currentTarget)}}}>Provider settings</Button>}
    {current&&'ref'in node.target&&<Button size="small" onClick={()=>onSetup({kind:'edit',nodeId:node.id,target:node.target,agent:current})}>Edit Agent</Button>}
   </Stack>
  </Stack>
  {pages.error&&<Alert severity="error" action={<Button onClick={()=>void pages.refetch()}>Retry</Button>}>Agents Could Not Be Loaded. {pages.error.message}</Alert>}
  {open&&pages.hasNextPage&&<Button disabled={pages.isFetching} onClick={()=>void pages.fetchNextPage()}>Load More Agents</Button>}
  {selected.error&&<Alert severity="warning">The Selected Agent Is Unavailable. {selected.error.message}</Alert>}
  {current&&node.target.kind==='persistent_organization'&&<Button size="small" sx={{alignSelf:'flex-start'}} onClick={()=>onSetup({kind:'organization',nodeId:node.id,target:node.target,agent:current,chatId:current.conversationId})}>Team Setup…</Button>}
  {node.target.kind==='persistent_agent'&&selectedId&&<Stack ref={setup}><AgentJobHandlingField value={node.jobHandling} instructionsUnavailable={instructionsUnavailable} onChange={mode=>onDefinition(changeAgentJobHandling(definition,node,mode))}/></Stack>}
  <VariableTextField parameters={definition.parameters} label="Agent Instructions" placeholder={node.jobHandling==='steer'?'Enter the instructions to send':'Describe The Work And Expected Result For This Step'} multiline minRows={4} value={node.instructions} onValueChange={instructions=>update({...node,instructions})}/>
  {template&&<Stack ref={setup} component="section" aria-label={template.kind==='organization'?'Team Setup':'Agent Setup'} spacing={1.5}><Typography variant="subtitle2">{template.kind==='organization'?'Team Setup':'Agent Setup'}</Typography>
   {template.agents.map(member=>{const engine=engines.find(item=>item.id===bindings.engines?.[member.engine]),resolvedModel=member.model??engine?.defaultModel??'',runtime=runtimeControlState(engine,{model:resolvedModel,effort:member.effort??''}),defaultEffort=engine?.models.find(item=>item.id===resolvedModel)?.defaultEffort??engine?.defaultEffort;const change=(patch:Partial<typeof member>)=>setTemplate({...template,agents:template.agents.map(item=>item.ref===member.ref?{...item,...patch}:item)});const invalid=!available(engine)||!modelSelectionIsCompatible(engine,member.model??'')||Boolean(member.effort&&!runtime.efforts.some(option=>option.id===member.effort&&!option.disabled));
    return <Stack key={member.ref} data-template-member={member.ref} spacing={1.5} sx={{pb:1,borderBottom:template.kind==='organization'?'1px solid':undefined,borderColor:'divider'}}>
     <TextField data-branch-field="title" label="Agent Name" required error={showErrors&&(!member.title.trim()||[...member.title].length>60)} size="small" value={member.title} onChange={event=>change({title:event.target.value})}/>
     <TextField data-branch-field="initialInstructions" label="Agent Role" placeholder="Describe This Agent’s Standing Role And Responsibilities" size="small" multiline minRows={2} value={member.initialInstructions??''} onChange={event=>change({initialInstructions:event.target.value})}/>
     <Accordion disableGutters expanded={Boolean(aiOpen[member.ref]??engine?.workflowDispatchBlocked)||validationRequest>0&&invalid||validationIssue?.section==='agent_setup'&&(!validationIssue.templateMemberRef||validationIssue.templateMemberRef===member.ref)&&['engine','model','effort'].includes(validationIssue.field??'')} onChange={(_event,expanded)=>setAiOpen(current=>({...current,[member.ref]:expanded}))}><AccordionSummary expandIcon={<ExpandMoreIcon/>}>AI Settings</AccordionSummary><AccordionDetails><Stack spacing={1.5}>
      <TextField data-branch-field="engine" select label="Engine" size="small" required error={Boolean(engine?.workflowDispatchBlocked)||showErrors&&!available(engine)} value={bindings.engines?.[member.engine]??''} onChange={event=>{const engineRef=node.id+'_'+member.ref+'_engine',nextEngine=engines.find(item=>item.id===event.target.value),model=member.model&&nextEngine?.models.some(option=>option.id===member.model)?member.model:undefined;onDraft({definition:{...definition,templates:{...definition.templates,[('templateRef'in node.target?node.target.templateRef:'')]:{...template,agents:template.agents.map(item=>item.ref===member.ref?{...item,engine:engineRef,model,effort:member.effort&&model&&effortOptionsForModel(nextEngine,model).some(option=>option.id===member.effort)?member.effort:undefined}:item)}}},bindings:{...bindings,engines:{...bindings.engines,[engineRef]:event.target.value}}})}}><MenuItem value="">Choose An Engine</MenuItem>{engines.map(option=><MenuItem value={option.id} key={option.id} disabled={!available(option)}>{option.displayName}{available(option)?'':` — ${option.workflowDispatchBlocked?'Chat only':engineUnavailableReason(option)}`}</MenuItem>)}</TextField>
      <TextField data-branch-field="model" disabled={!available(engine)} select SelectProps={{displayEmpty:true}} InputLabelProps={{shrink:true}} label="Model" size="small" value={member.model??''} onChange={event=>change({model:event.target.value||undefined,effort:undefined})}><MenuItem value="">Default — {engine?.models.find(option=>option.id===engine.defaultModel)?.label??engine?.defaultModel??'Unavailable'}</MenuItem>{runtime.models.map(option=><MenuItem key={option.id} value={option.id} disabled={option.disabled}>{option.label}</MenuItem>)}</TextField>
      {(runtime.efforts.length > 0 || member.effort) && <TextField data-branch-field="effort" disabled={!available(engine)} select SelectProps={{displayEmpty:true}} InputLabelProps={{shrink:true}} label="Reasoning Effort" size="small" value={member.effort??''} onChange={event=>change({effort:event.target.value||undefined})}><MenuItem value="">Default — {effortLabel(runtime.efforts.find(option=>option.id===defaultEffort))??defaultEffort??'Unavailable'}</MenuItem>{runtime.efforts.map(option=><MenuItem key={option.id} value={option.id} disabled={option.disabled}>{effortLabel(option)}</MenuItem>)}</TextField>}
      {invalid&&<Alert severity="warning">{engine?.workflowDispatchBlocked?'This provider is available for Chat only. Choose a provider that supports workflow steps.':'Check The Engine And Its Available Model And Reasoning Settings.'}</Alert>}
     </Stack></AccordionDetails></Accordion>
     {member.ref!==template.rootRef&&<><TextField data-branch-field="managerRef" select label="Reports To" size="small" value={member.managerRef??template.rootRef} onChange={event=>change({managerRef:event.target.value})}>{template.agents.filter(item=>item.ref!==member.ref).map(item=><MenuItem key={item.ref} value={item.ref}>{item.title}</MenuItem>)}</TextField><Button color="error" onClick={()=>setTemplate({...template,agents:template.agents.filter(item=>item.ref!==member.ref).map(item=>item.managerRef===member.ref?{...item,managerRef:template.rootRef}:item)})}>Remove Team Member</Button></>}
    </Stack>;
   })}
   {template.kind==='organization'&&<Button onClick={()=>setTemplate({...template,agents:[...template.agents,{ref:'worker_'+createClientId(),title:'Specialist',engine:'default',managerRef:template.rootRef,managementPermissions:{allowAutomaticDescendantDeletion:false,allowAutomaticDescendantReorganization:false}}]})}>Add Team Member</Button>}
  </Stack>}
 </>;
}
