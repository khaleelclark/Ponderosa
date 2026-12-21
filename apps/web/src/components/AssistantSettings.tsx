import {useRef,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {Alert,Button,FormControlLabel,Stack,Switch,TextField} from '@mui/material';
import {normalizeAssistantTimeZone,type AssistantStatusDto} from '@ponderosa/core';
import {requestJson} from '../api/real';
import {useMutationNotification} from './MutationNotifications';

export function AssistantSettings():JSX.Element {
 const client=useQueryClient(),pending=useRef(false);
 const notify=useMutationNotification();
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 const status=useQuery({queryKey:['assistant-status'],queryFn:()=>requestJson<AssistantStatusDto>('/api/branches/assistant')});
 const change=async(enabled:boolean)=>{
  if(pending.current)return;
  pending.current=true;setBusy(true);setError('');
  try{
   const next=await requestJson<AssistantStatusDto>('/api/branches/assistant',{method:'POST',body:JSON.stringify({enabled})});
   client.setQueryData(['assistant-status'],next);
   // Initialization is a one-time POST; mutable identity comes from the GET.
   await client.invalidateQueries({queryKey:['assistant-status']});
  }catch(cause){setError(cause instanceof Error?cause.message:String(cause));}
  finally{pending.current=false;setBusy(false);}
 };
 const [editedZone,setEditedZone]=useState<string>();
 const zone=editedZone??status.data?.timeZone??'';
 const canonicalZone=normalizeAssistantTimeZone(zone.trim());
 const saveZone=async()=>{
  if(pending.current||!canonicalZone)return;
  pending.current=true;setBusy(true);setError('');
  try{
   const next=await requestJson<AssistantStatusDto>('/api/branches/assistant/time-zone',{
    method:'PUT',body:JSON.stringify({timeZone:canonicalZone}),
   });
   client.setQueryData(['assistant-status'],next);
   setEditedZone(undefined);
   notify({key:'assistant-time-zone',message:'Time Zone Saved'});
  }catch(cause){
   const detail=cause instanceof Error?cause.message:String(cause);
   setError(detail);
   notify({key:'assistant-time-zone',severity:'error',message:'Time Zone Not Saved',details:detail});
  }
  finally{pending.current=false;setBusy(false);}
 };
 const name=status.data?.app?.title??'Assistant';
 return <Stack spacing={1}>
  <FormControlLabel label={status.data?.enabled?`${name} Enabled`:`${name} Disabled`} control={<Switch checked={status.data?.enabled??false} disabled={busy||status.isPending||status.isError} onChange={(_,value)=>void change(value)}/>}/>
  {status.data?.enabled&&<Stack component="form" direction={{xs:'column',sm:'row'}} spacing={1} alignItems={{sm:'start'}}
    onSubmit={event=>{event.preventDefault();void saveZone();}}>
   <TextField size="small" label="Assistant time zone" value={zone} disabled={busy}
    onChange={event=>setEditedZone(event.target.value)}
    helperText={zone&&!canonicalZone?'Enter an IANA time zone such as America/New_York.':'Used when a new schedule has no explicit zone.'}
    error={Boolean(zone&&!canonicalZone)}/>
   <Button type="submit" disabled={busy||!canonicalZone||canonicalZone===status.data.timeZone}>Save time zone</Button>
  </Stack>}
  <Button color="inherit" variant="text" href="/assistant" sx={{alignSelf:'start'}}>Open {name}</Button>
  {(error||status.isError)&&<Alert severity="error" action={status.isError?<Button onClick={()=>void status.refetch()}>Retry</Button>:undefined}>{error||status.error?.message}</Alert>}
 </Stack>;
}
