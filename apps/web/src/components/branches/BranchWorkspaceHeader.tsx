import {useCallback,type ComponentProps,type ReactNode,type RefObject} from 'react';
import DataUsageOutlined from '@mui/icons-material/DataUsageOutlined';
import {PrimaryHeaderActionsOutlet} from '../PrimaryHeaderActions';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import ChatBubbleOutline from '@mui/icons-material/ChatBubbleOutline';
import PlayCircleOutline from '@mui/icons-material/PlayCircleOutline';
import PlayArrowOutlined from '@mui/icons-material/PlayArrowOutlined';
import SettingsOutlined from '@mui/icons-material/SettingsOutlined';
import {Box,Button,IconButton,Stack,Tooltip,Typography} from '@mui/material';
import {branchTabs,type BranchTab} from '../../branchesRouting';
import {TabbedWorkspaceFrame} from '../WorkspaceFrame';
import {SemanticStatusCircle,semanticStatusColorToken} from '../SemanticStatus';
import {ChatOverflowMenu,type ChatOverflowAction} from '../ChatOverflowMenu';
import type {BranchRunCountsDto} from '@ponderosa/core';
import {branchRunStatus} from './branchRunStatus';

/** Branch actions adapt the shared workspace chrome; publication stays with its owner. */
export function BranchWorkspaceHeader({name,tab,published,dirty,runCounts,executionsUnavailable=false,onRun,runButton,runLabel='Run once',runPending=false,runDisabled=false,availability,availabilityToggle,onReview,reviewDisabled,reviewPending,onTab,onExport,onUpdate,onRename,onHistory,onEditJson,onVariables,onDiscard,discardDisabled=true}:{
 name:string;tab:BranchTab;published:boolean;dirty:boolean;runCounts?:BranchRunCountsDto;executionsUnavailable?:boolean;
 onRun?():void;runButton?:RefObject<HTMLButtonElement>;runLabel?:string;runPending?:boolean;runDisabled?:boolean;availability?:ReactNode;availabilityToggle?:ComponentProps<typeof ChatOverflowMenu>['leadingToggle'];
 onReview?():void;reviewDisabled?:boolean;reviewPending?:boolean;
 onTab(tab:BranchTab):void;onExport(mode:'template'|'full'):void;onUpdate():void;onRename():void;onHistory?():void;onEditJson?():void;onVariables?():void;onDiscard?():void;discardDisabled?:boolean;
}):JSX.Element{
 const activity=branchRunStatus(runCounts,executionsUnavailable);
 const executionTooltip=<>{activity.lines.map(line=><Box key={line}>{line}</Box>)}</>;
 const executionIcon=<Tooltip describeChild title={executionTooltip}><Box component="span" sx={{position:'relative',display:'inline-flex'}}><PlayCircleOutline/>
  <Box component="span" aria-hidden sx={theme=>({position:'absolute',top:-3,right:-4,color:semanticStatusColorToken(activity.status,theme.palette.mode)})}><SemanticStatusCircle/></Box>
 </Box></Tooltip>;
 const description=executionsUnavailable&&activity.total!==undefined?`${activity.label} · Updates delayed`:activity.label;
 const tabItems={workflow:{label:'Workflow',icon:<AccountTreeOutlined/>},executions:{label:'Executions',shortLabel:'Runs',icon:executionIcon,description,disabled:!published},chats:{label:'Chats',icon:<ChatBubbleOutline/>},settings:{label:'Settings',icon:<SettingsOutlined/>}};
 const tabs={idPrefix:'branch',value:tab,label:'Workflow Views',onChange:onTab,items:branchTabs.map(value=>({value,...tabItems[value]}))};
 const runDescription=runDisabled&&published?'branch-availability-feedback':undefined;
 const runAction=onRun&&(runLabel==='Run once'
  ?<Tooltip title={runPending?'Submitting…':'Run once'}><span style={{display:'inline-flex'}}>
   <IconButton ref={runButton} aria-label="Run once" aria-busy={runPending||undefined} aria-describedby={runDescription}
    disabled={runPending||runDisabled} onClick={onRun} color="primary"
    sx={{width:32,height:32,'@media (max-width: 899.95px), (pointer: coarse)':{width:44,height:44}}}>
    <PlayArrowOutlined fontSize="small"/>
   </IconButton>
  </span></Tooltip>
  :<Button ref={runButton} variant="soft" disabled={runPending||runDisabled} aria-describedby={runDescription}
   onClick={onRun} sx={{whiteSpace:'nowrap',px:{xs:1,sm:1.5}}}>{runPending?'Submitting…':runLabel}</Button>);

 return <Box sx={{flexShrink:0,minWidth:0}}><TabbedWorkspaceFrame icon={<AccountTreeOutlined/>} title={name}
  compactActions={<BranchHeaderActions compact availabilityToggle={availabilityToggle} onRename={onRename} onDiscard={onDiscard} discardDisabled={discardDisabled} onExport={onExport} onUpdate={onUpdate} onHistory={onHistory} onEditJson={onEditJson} onVariables={onVariables}
    quickActions={[
      ...(onRun?[{label:runLabel,onSelect:onRun,disabled:runPending||runDisabled,icon:<PlayArrowOutlined fontSize="small"/>}]:[]),
      ...(onReview?[{label:'Review and publish changes',onSelect:onReview,disabled:reviewDisabled||reviewPending}]:[]),
    ]}/>}
  meta={availability}
  identityStatus={dirty&&<Tooltip describeChild title="Unpublished Changes"><Typography component="span" tabIndex={0} aria-label="Editing" variant="caption" color="warning.main" sx={{flexShrink:0}}>Editing</Typography></Tooltip>}
  primaryActions={<Stack direction="row" spacing={.5} alignItems="center">{runAction}
   {onReview&&<Button variant="contained" disabled={reviewDisabled} aria-busy={reviewPending||undefined} onClick={onReview} sx={{whiteSpace:'nowrap'}}>Review and publish changes</Button>}
   <BranchHeaderActions onRename={onRename} onDiscard={onDiscard} discardDisabled={discardDisabled} onExport={onExport} onUpdate={onUpdate} onHistory={onHistory} onEditJson={onEditJson} onVariables={onVariables}/></Stack>}
  tabs={tabs}/></Box>;

}

/** The existing global usage observer renders into the Branch's own menu. */
function BranchHeaderActions({onRename,onDiscard,discardDisabled,onExport,onUpdate,onHistory,onEditJson,onVariables,quickActions,compact,availabilityToggle}:Pick<Parameters<typeof BranchWorkspaceHeader>[0],'onRename'|'onDiscard'|'discardDisabled'|'onExport'|'onUpdate'|'onHistory'|'onEditJson'|'onVariables'> & {quickActions?:ChatOverflowAction[];compact?:boolean;availabilityToggle?:ComponentProps<typeof ChatOverflowMenu>['leadingToggle']}):JSX.Element{
 const renderMenu=useCallback((openUsage?: (anchor:HTMLElement)=>void,fullTrigger?:ReactNode)=><Box sx={{display:"flex",alignItems:"center",gap:.5}}>{!compact&&fullTrigger}<ChatOverflowMenu label="Workflow Actions" showExports={false} transcriptMarkdown="" transcriptFileName="" leadingToggle={availabilityToggle} actions={[
  ...(openUsage&&(compact||!fullTrigger)?[{label:'Provider Usage',icon:<DataUsageOutlined fontSize="small"/>,onSelect:openUsage}]:[]),
  ...(quickActions??[]),
  {label:'Rename…',onSelect:onRename},
  ...(onHistory?[{label:'Version History',onSelect:onHistory}]:[]),
  ...(onVariables?[{label:'Workflow variables',onSelect:onVariables}]:[]),
  ...(onEditJson?[{label:'Edit Workflow JSON…',onSelect:onEditJson}]:[]),
  {label:'Discard Changes',onSelect:()=>onDiscard?.(),disabled:discardDisabled},
  {label:'Export Template',onSelect:()=>onExport('template')},
  {label:'Export Full',onSelect:()=>onExport('full')},
  {label:'Apply Package Update…',onSelect:onUpdate},
 ]}/></Box>,[onRename,onDiscard,discardDisabled,onExport,onUpdate,onHistory,onEditJson,onVariables,quickActions,compact,availabilityToggle]);
 return <PrimaryHeaderActionsOutlet renderTrigger={renderMenu} fallback={renderMenu()}/>;
}
