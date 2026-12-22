// Deferred DOM fixture. No execution or preparation authorized.
import {createRoot} from 'react-dom/client';
import {NativeTaskControls} from '../../apps/web/src/components/NativeTaskControls';
import {currentProductScope} from '../../apps/web/src/api/productScope';
import {waitForMountedCondition} from '../shared/mounted-controls';
const assert=(value:unknown,message:string)=>{if(!value)throw Error(message);};
const button=(text:string)=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent===text);
const click=async(text:string)=>{await waitForMountedCondition(()=>button(text)?.disabled===false,text);button(text)!.click();};
const hasText=(text:string)=>document.body.textContent?.includes(text);
export async function nativeTasksUiRegression(){
 const host=document.createElement('div');document.body.append(host);let root=createRoot(host);const original=globalThis.fetch;
 const agent:any={id:'native-task-source',projectId:'project',conversationId:'chat',activeEngine:'claude',workingCopy:{state:'ready',rootPath:'/work'}};
 const key=`native-task-stops:${JSON.stringify([window.location.origin,currentProductScope(),agent.id])}`,prior=localStorage.getItem(key);localStorage.removeItem(key);
 let posts=0,body:any,boundary={runId:'source-run',sourceFence:9,sessionId:'native-session'};const gets:string[]=[];
 globalThis.fetch=async(input,init)=>{
  const url=String(input);assert(url.includes('/native-tasks'),'operator task routes only');
  if(init?.method==='POST'){posts++;body=JSON.parse(String(init.body));assert(JSON.stringify(JSON.parse(localStorage.getItem(key)!)[0])===JSON.stringify(body),'persist exact command before POST');throw Error('Lost response');}
  gets.push(url);if(url.includes('/stops/'))return new Response(JSON.stringify({...body,outcome:'acknowledged',processDrainObserved:false}),{headers:{'content-type':'application/json'}});
  return new Response(JSON.stringify({...boundary,tasks:[{taskKey:'exact-key',taskId:'actual-native',kind:'background',cancellable:true},{taskKey:'cron-key',taskId:'actual-cron',kind:'cron',cancellable:false}]}),{headers:{'content-type':'application/json'}});
 };
 try{
  root.render(<NativeTaskControls agent={agent}/>);await click('Inspect Native Tasks');await click('Refresh Live Inventory');
  await waitForMountedCondition(()=>hasText('actual-cron'),'live inventory renders');
  assert(Array.from(document.querySelectorAll('button')).some(b=>b.textContent==='Native Stop Unavailable'&&b.disabled),'cron cannot stop');
  await click('Stop Native Task');await click('Stop Task');
  await waitForMountedCondition(()=>hasText('Lost response · no replay'),'lost stop response renders');
  assert(posts===1,'one POST');
  root.unmount();root=createRoot(host);root.render(<NativeTaskControls agent={agent}/>);await click('Inspect Native Tasks');await click('Read Original Receipt');
  await waitForMountedCondition(()=>hasText('Outcome acknowledged'),'original acknowledgment renders');
  assert(posts===1&&gets.some(url=>url.includes(`/stops/${body.idempotencyKey}`)&&url.includes('sourceFence=9')),'remount GET original key/boundary only');
  assert(document.body.textContent?.includes('acknowledged')&&document.body.textContent?.includes('processDrainObserved: false'),'honest acknowledgment');
  boundary={runId:'replacement-run',sourceFence:10,sessionId:'new-session'};await click('Refresh Live Inventory');
  await waitForMountedCondition(()=>hasText('Run replacement-run · fence 10'),'replacement inventory renders');
  await click('Read Original Receipt');
  await waitForMountedCondition(()=>hasText('Original-key receipt read'),'drift recovery receipt renders');
  assert(posts===1&&gets.filter(url=>url.includes(`/stops/${body.idempotencyKey}`)&&url.includes('sourceFence=9')).length===2,'drift recovery reads the original receipt without another stop');
 }finally{root.unmount();host.remove();globalThis.fetch=original;if(prior===null)localStorage.removeItem(key);else localStorage.setItem(key,prior);}
}
