import {useQueryClient} from '@tanstack/react-query';
import {Alert,Box,Button} from '@mui/material';
import {useMutationNotification} from './components/MutationNotifications';
import {useCallback,useEffect,useRef,useState} from 'react';
import {currentProductScope} from './api/productScope';
import type {AssistantMountApi,AssistantMountProps} from './assistantMount';
import {loadAssistantRuntime,resetFailedAssistantRuntime} from './assistantRuntime';

/** Keeps the live Core sidebar and the canonical Branch-owned Assistant together without sharing API module state. */
export function AssistantSurface(props:AssistantMountProps):JSX.Element{
 const notify=useMutationNotification();
 const client=useQueryClient();
 const onIdentityChanged=useCallback(()=>{void client.invalidateQueries({queryKey:['assistant-status']});},[client]);
 const mountProps={...props,notify,onIdentityChanged};
 const host=useRef<HTMLDivElement|null>(null),api=useRef<AssistantMountApi>();
 const latest=useRef(mountProps);latest.current=mountProps;
 const [error,setError]=useState(''),[attempt,setAttempt]=useState(0);
 const [opening,setOpening]=useState(true);
 useEffect(()=>{
  let active=true;
  void loadAssistantRuntime().then(runtime=>{
   if(!active||!host.current)return;
   if(currentProductScope()!=='dev'||runtime.productScope()!=='branches')throw Error('Assistant transport is not isolated from Ponderosa.');
   runtime.mount(host.current,latest.current);api.current=runtime;setOpening(false);
  }).catch(cause=>{if(active){setOpening(false);setError(cause instanceof Error?cause.message:String(cause));}});
  return()=>{active=false;api.current?.unmount();api.current=undefined;};
 },[attempt]);
 useEffect(()=>{api.current?.update({...props,notify,onIdentityChanged});},[props,notify,onIdentityChanged]);
 return <Box sx={{height:'100%',minHeight:0,minWidth:0,display:'flex',flexDirection:'column'}}>
  {opening&&!error&&<Box role="status" sx={{p:2,color:"text.secondary"}}>Opening Assistant…</Box>}
  {error&&<Alert severity="error" action={<Button onClick={()=>{resetFailedAssistantRuntime();setError('');setOpening(true);setAttempt(value=>value+1);}}>Retry</Button>}>{error}</Alert>}
  <Box ref={host} data-assistant-root sx={{flex:1,minHeight:0,minWidth:0,display:'flex','& > *':{flex:1,minHeight:0,minWidth:0}}}/>
 </Box>;
}
