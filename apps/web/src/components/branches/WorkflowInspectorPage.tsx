import {Box,IconButton,Stack,Tooltip,Typography} from '@mui/material';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import {useLayoutEffect,useRef,type ReactNode} from 'react';

export function WorkflowInspectorPage({title,status,onBack,headerAction,backLabel='Back to workflow',pending=false,children,actions}:{
 title:ReactNode;status?:string;onBack():void;headerAction?:ReactNode;backLabel?:string;pending?:boolean;children:ReactNode;actions?:ReactNode;
}):JSX.Element {
 const back=useRef<HTMLButtonElement>(null),page=useRef<HTMLDivElement>(null);
 useLayoutEffect(()=>{
  const root=page.current;
  if(root?.getClientRects().length&&!root.contains(document.activeElement))back.current?.focus({preventScroll:true});
 },[]);
 return <Stack ref={page} onKeyDown={event=>{if(event.key==='Escape'&&!pending&&!event.defaultPrevented&&page.current?.contains(event.target as Node)){event.stopPropagation();onBack()}}} sx={{height:'100%',minHeight:0,minWidth:0}} aria-busy={pending||undefined}>
  <Stack direction="row" alignItems="center" gap={1} sx={{px:2,py:1,borderBottom:1,borderColor:'divider'}}>
   <Tooltip describeChild disableInteractive title={backLabel} placement="left"
    slotProps={{popper:{popperOptions:{strategy:'fixed'},modifiers:[{name:'preventOverflow',options:{padding:8}}]}}}>
    <Box component="span" sx={{display:'inline-flex',flexShrink:0}}>
     <IconButton ref={back} data-inspector-back aria-label={backLabel} color="inherit" disabled={pending} onClick={onBack} sx={{width:44,height:44}}><ArrowBackIcon/></IconButton>
    </Box>
   </Tooltip>
   {status===undefined?<Typography component="h2" variant="h6" sx={{flex:1,minWidth:0,overflowWrap:'anywhere'}}>{title}</Typography>:<Box sx={{flex:1,minWidth:0,overflowWrap:'anywhere'}}>
    <Typography component="h2" variant="h6">{title}</Typography>
    <Typography role="status" variant="caption" color="warning.main">{status}</Typography>
   </Box>}
   {headerAction}
  </Stack>
  <Box data-inspector-scroll sx={{flex:1,minHeight:0,overflow:'auto',overscrollBehavior:'contain',p:2,overflowWrap:'anywhere'}}>{children}</Box>
  {actions&&<Stack direction="row" gap={1} useFlexGap flexWrap="wrap" justifyContent="flex-end" sx={{px:2,py:1,borderTop:1,borderColor:'divider','& .MuiButton-root':{minHeight:44}}}>{actions}</Stack>}
 </Stack>;
}
