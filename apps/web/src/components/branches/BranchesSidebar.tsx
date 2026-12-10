import {WORKSPACE_SIDEBAR_DEFAULT_WIDTH} from "../../workspaceSidebarState";
import SearchIcon from '@mui/icons-material/Search';
import {Box,IconButton,Tooltip} from '@mui/material';
import type {ReactNode} from 'react';
import type {OperatorProfileDto} from '@ponderosa/core';
import type {BranchGlobalView} from '../../branchesRouting';
import {SharedSidebarFrame,SidebarHeader,SidebarOperatorFooter} from '../WorkspaceSidebar.chrome';
export function BranchesSidebar({panel,notifications,drawer=false,collapsed=false,width=WORKSPACE_SIDEBAR_DEFAULT_WIDTH,onCollapsedChange,onWidthChange,onDismiss,onHome,onSearch,profile,onGlobal}:{panel:ReactNode;notifications?:ReactNode;drawer?:boolean;collapsed?:boolean;width?:number;onCollapsedChange?(value:boolean):void;onWidthChange?(value:number):void;onDismiss?():void;onHome():void;onSearch():void;profile?:OperatorProfileDto;onGlobal(view:BranchGlobalView):void}):JSX.Element|null {
 return <SharedSidebarFrame drawer={drawer} collapsed={collapsed} width={width} onWidthChange={onWidthChange} label="Workflows Navigation">
  <SidebarHeader title="Ponderosa" drawer={drawer} onHome={onHome} onCollapse={drawer?onDismiss:()=>onCollapsedChange?.(true)} actions={<><Tooltip title="Search Workflow Chats (Ctrl Or Command + K)"><IconButton aria-label="Search Workflow Chats" onClick={onSearch}><SearchIcon fontSize="small"/></IconButton></Tooltip>{notifications}</>}/>
  <Box sx={{gridRow:2,minHeight:0,minWidth:0,display:'flex','& > *':{flex:1,minWidth:0}}}>{panel}</Box>
  {profile&&<SidebarOperatorFooter profile={profile} drawer={drawer} onSettings={()=>onGlobal('general')}/>}
 </SharedSidebarFrame>;
}
