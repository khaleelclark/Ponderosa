import {waitForMountedCondition} from '../shared/mounted-controls';
// Deferred mounted regression; run only in the existing browser harness when authorized.
import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {LifecycleReview} from '../../apps/web/src/components/lifecycle/LifecycleReview';
import {currentProductScope} from '../../apps/web/src/api/productScope';
const assert=(value:unknown,message:string)=>{if(!value)throw Error(message);};
const settle=async()=>{for(let i=0;i<6;i++)await new Promise(resolve=>setTimeout(resolve,0));};
const button=(text:string)=>Array.from(document.querySelectorAll('button')).find(item=>item.textContent===text)!;
const check=()=>{(Array.from(document.querySelectorAll('input[type=checkbox]')).find(item=>!item.closest('label')?.textContent?.includes('Release Source Pins')) as HTMLInputElement).click();};
export async function lifecycleReviewRegression():Promise<void>{
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host),client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
 const originalFetch=globalThis.fetch,path='/api/lifecycle/destinations/admission';
 const storageKey=JSON.stringify(['lifecycle-command',window.location.origin,currentProductScope(),path]),saved=localStorage.getItem(storageKey);localStorage.removeItem(storageKey);
 const posts:{url:string;body:any}[]=[];let phase='destination',retired=false,reviewHash='review-1';
 const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
 globalThis.fetch=async(input,init)=>{
  const url=String(input),method=init?.method??'GET';
  if(method==='POST'){
   const body=JSON.parse(String(init?.body));posts.push({url,body});
   if(phase==='custody'){reviewHash='review-2';return json({error:'Current custody proof changed'},409);}
   assert(localStorage.getItem(storageKey)?.includes(body.commandKey),'persist original command before mutation');
   if(url.endsWith('/approve'))return json({admissionId:'admission',reviewHash:'review-1',operatorId:'local-operator',choice:body});
   assert(url.endsWith('/retire'),'only exact supported retirement mutation');retired=true;throw new TypeError('Response lost');
  }
  if(url.endsWith('/receipt'))return retired?json({admissionId:'admission',commandKey:posts[0].body.commandKey,reviewHash:'review-1',releasedSourcePins:false,retiredAt:'now'}):json({error:'No receipt'},404);
  if(phase==='memory')return json({hold:{id:'legacy',legacy:true,state:'unsettled',sha256:'hold'},reviewSha256:'memory',canReconcile:false,backendDrainEvidenceRequired:true,reason:'Legacy effect metadata absent'});
  if(phase==='custody')return json({custodyId:'custody',state:'retained',sourceAgentIds:[],references:reviewHash==='review-2'?['new pin']:[],blockers:[],files:[{name:'original',byteLength:3,sha256:'bytes'}],reviewSha256:reviewHash});
  return json({admissionId:'admission',reviewHash:'review-1',state:'staged',stage:null,evidenceRevision:'evidence',references:['checkpoint pin'],canReleaseSourcePins:false,preserveOnlyPermanent:true,globalRuntimeQuiescenceRequired:true,reservation:{custody:{checkpointId:'cut',sourceChatId:'chat',agentIds:['agent'],custodyId:'custody',intent:{executionId:'run',resourceStepId:'step',resourceGeneration:0}}}});
 };
 const render=(key:string,kind:'destination'|'custody'|'memory',id:string)=>root.render(<QueryClientProvider client={client}><LifecycleReview key={key} kind={kind} id={id}/></QueryClientProvider>);
 try{
  render('first','destination','admission');await settle();button('Review Destination Retirement').click();await settle();
  assert(posts.length===0,'review cannot approve or retire');assert(document.body.textContent?.includes('permanent'),'show permanent preserve-only disposition');
  assert((Array.from(document.querySelectorAll('input[type=checkbox]')).find(item=>item.closest('label')?.textContent?.includes('Release Source Pins')) as HTMLInputElement).disabled,'referenced source pins cannot release');
  check();await settle();button('Approve Retirement Choice').click();await settle();button('Confirm Exact Command').click();await settle();
  assert(posts.length===1&&posts[0].url.endsWith('/approve'),'approval cannot retire automatically');
  button('Confirm Retirement').click();await settle();button('Retire Destination').click();await settle();assert(posts.length===2&&localStorage.getItem(storageKey),'lost response retains exact choice');
  assert(JSON.stringify(posts[0].body)===JSON.stringify(posts[1].body),'approval and retirement use identical body and key');
  render('remount','destination','admission');await settle();button('Review Destination Retirement').click();await settle();button('Inspect Retirement Receipt').click();await settle();
  assert(posts.length===2&&!localStorage.getItem(storageKey),'pure exact receipt lookup clears without replay');
  phase='memory';render('legacy','memory','legacy');await settle();button('Review Memory Hold').click();await waitForMountedCondition(()=>button('Reconcile And Preserve Evidence'),'legacy review renders');assert((button('Reconcile And Preserve Evidence') as HTMLButtonElement).disabled,'legacy unknown effects stay held');
  phase='custody';render('stale','custody','custody');await settle();button('Review Checkpoint Evidence').click();await waitForMountedCondition(()=>button('Reconcile And Preserve Evidence'),'custody review renders');check();await settle();button('Reconcile And Preserve Evidence').click();await settle();button('Confirm Exact Command').click();await settle();
  assert(posts.length===3,'stale response cannot retry automatically');assert(document.body.textContent?.includes('Exact command retained'),'stale outcome retains original command');
 }finally{root.unmount();client.clear();host.remove();globalThis.fetch=originalFetch;localStorage.removeItem(JSON.stringify(['lifecycle-command',window.location.origin,currentProductScope(),'/api/lifecycle/checkpoint-custody/custody']));if(saved===null)localStorage.removeItem(storageKey);else localStorage.setItem(storageKey,saved);}
}

// A rejected note must never become a locked, retained recovery command.
export async function lifecycleNoteValidationRegression():Promise<void>{
 const host=document.createElement('div');document.body.append(host);
 const root=createRoot(host),client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
 const originalFetch=globalThis.fetch,origin=window.location.origin,scope=currentProductScope();
 const memoryPath='/api/local-memory/mutation-holds/note-validation',importPath='/api/lifecycle/agent-imports/note-validation';
 const key=(path:string)=>JSON.stringify(['lifecycle-command',origin,scope,path]);
 const keys=[key(memoryPath),key(importPath)],saved=keys.map(k=>localStorage.getItem(k));
 keys.forEach(k=>localStorage.removeItem(k));
 const posts:Array<{url:string;body:any}>=[],json=(value:unknown)=>new Response(JSON.stringify(value),{status:200,headers:{'content-type':'application/json'}});
 globalThis.fetch=async(input,init)=>{
  const url=String(input);
  if(init?.method==='POST'){
   const body=JSON.parse(String(init.body));posts.push({url,body});
   assert(localStorage.getItem(key(memoryPath))?.includes(body.commandKey),'save exact command before dispatch');
   throw new TypeError('Synthetic lost response');
  }
  if(url.includes('/api/local-memory/mutation-holds/'))return json({hold:{id:'note-validation',legacy:false,state:'unsettled',sha256:'a'.repeat(64)},reviewSha256:'b'.repeat(64),canReconcile:true,backendDrainEvidenceRequired:true});
  if(url.includes('/api/lifecycle/agent-imports/'))return json({operationId:'note-validation',reviewSha256:'c'.repeat(64),canRetireMutationFree:true,blockers:[]});
  throw Error('Unexpected request: '+url);
 };
 const render=(kind:'memory'|'import',mount:string)=>root.render(<QueryClientProvider client={client}><LifecycleReview key={mount} kind={kind} id="note-validation"/></QueryClientProvider>);
 const write=async(value:string)=>{
  const field=document.querySelector('textarea:not([aria-hidden="true"])') as HTMLTextAreaElement;
  assert(field,'note field exists');
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(field,value);
  field.dispatchEvent(new Event('input',{bubbles:true}));await settle();
 };
 const approve=async()=>{check();await settle();};
 try{
  render('memory','memory');await settle();button('Review Memory Hold').click();await settle();
  await write(' 123456789012345 ');await approve();
  assert(button('Reconcile And Preserve Evidence').disabled,'15 trimmed characters cannot submit memory reconciliation');
  assert(posts.length===0&&!localStorage.getItem(key(memoryPath)),'invalid input creates no retained command');
  await write('1234567890123456');await approve();
  assert(!button('Reconcile And Preserve Evidence').disabled,'16 characters can proceed');
  await write('  '+ 'x'.repeat(4096) +'  ');await approve();
  assert(!button('Reconcile And Preserve Evidence').disabled,'4096 trimmed characters can proceed');
  await write('x'.repeat(4097));await approve();
  assert(button('Reconcile And Preserve Evidence').disabled,'more than 4096 characters cannot submit');
  await write('1234567890123456');await approve();
  button('Reconcile And Preserve Evidence').click();await settle();
  assert(posts.length===0,'confirmation is required before dispatch');
  button('Confirm Exact Command').click();await settle();
  assert(posts.length===1&&posts[0].body.backendDrainEvidence==='1234567890123456','send the exact valid note');
  const retained=localStorage.getItem(key(memoryPath));
  assert(retained&&document.body.textContent?.includes('Exact command retained'),'unknown result keeps command locked');
  render('memory','memory-remount');await settle();button('Review Memory Hold').click();await settle();
  assert(localStorage.getItem(key(memoryPath))===retained&&posts.length===1,'remount never clears or replays an uncertain command');
  button('Retry Exact Command').click();await settle();button('Confirm Exact Command').click();await settle();
  assert(posts.length===2&&JSON.stringify(posts[0].body)===JSON.stringify(posts[1].body),'only an explicit retry resends the unchanged command');
  assert(localStorage.getItem(key(memoryPath))===retained,'another lost response retains the original command');

  render('import','import');await settle();button('Review Import Custody').click();await settle();
  await write('1234567');await approve();
  assert(button('Preserve Unresolved Operation').disabled,'7 characters cannot submit import reconciliation');
  await write('12345678');await approve();
  assert(!button('Preserve Unresolved Operation').disabled,'8 characters can proceed for imports');
  await write('x'.repeat(4097));await approve();
  assert(button('Preserve Unresolved Operation').disabled&&button('Retire Mutation-Free Import').disabled,'oversize notes block both import decisions');
  assert(!localStorage.getItem(key(importPath))&&posts.length===2,'invalid import note creates no retained command');
 }finally{
  root.unmount();client.clear();host.remove();globalThis.fetch=originalFetch;
  keys.forEach((k,i)=>{if(saved[i]===null)localStorage.removeItem(k);else localStorage.setItem(k,saved[i]!);});
 }
}

// Storage may fail before a POST or after an approval response; these are
// different outcomes and neither may silently discard an uncertain command.
export async function lifecycleStorageFailureRegression():Promise<void>{
 const host=document.createElement('div');document.body.append(host);
 const root=createRoot(host),client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
 const originalFetch=globalThis.fetch,originalSetItem=Storage.prototype.setItem;
 const scope=currentProductScope(),origin=window.location.origin;
 const memoryPath='/api/local-memory/mutation-holds/storage-failure',destinationPath='/api/lifecycle/destinations/storage-failure';
 const key=(path:string)=>JSON.stringify(['lifecycle-command',origin,scope,path]);
 const keys=[key(memoryPath),key(destinationPath)],saved=keys.map(k=>localStorage.getItem(k));
 keys.forEach(k=>localStorage.removeItem(k));
 let failBefore=false,failApprovalSave=false,mismatchedApproval=true;
 const posts:Array<{url:string;body:any}>=[],json=(value:unknown)=>new Response(JSON.stringify(value),{status:200,headers:{'content-type':'application/json'}});
 Storage.prototype.setItem=function(k:string,value:string){
  if(k===key(memoryPath)&&failBefore)throw new DOMException('Synthetic quota exceeded','QuotaExceededError');
  if(k===key(destinationPath)&&failApprovalSave&&JSON.parse(value).approved===true)throw new DOMException('Synthetic quota exceeded','QuotaExceededError');
  return originalSetItem.call(this,k,value);
 };
 globalThis.fetch=async(input,init)=>{
  const url=String(input);
  if(init?.method==='POST'){
   const body=JSON.parse(String(init.body));posts.push({url,body});
   if(url.endsWith('/approve'))return json({admissionId:'storage-failure',reviewHash:'review-1',operatorId:'local-operator',choice:mismatchedApproval?{...body,commandKey:'different'}:body});
   throw new TypeError('Synthetic lost response');
  }
  if(url.includes('/api/local-memory/mutation-holds/'))return json({hold:{id:'storage-failure',legacy:false,state:'unsettled',sha256:'a'.repeat(64)},reviewSha256:'b'.repeat(64),canReconcile:true,backendDrainEvidenceRequired:true});
  if(url.includes('/api/lifecycle/destinations/'))return json({admissionId:'storage-failure',reviewHash:'review-1',state:'staged',stage:null,evidenceRevision:'evidence',references:['pin'],canReleaseSourcePins:false,preserveOnlyPermanent:true,globalRuntimeQuiescenceRequired:true,reservation:{custody:{checkpointId:'cut',sourceChatId:'chat',agentIds:['agent'],custodyId:'custody',intent:{executionId:'run',resourceStepId:'step',resourceGeneration:0}}}});
  throw Error('Unexpected request: '+url);
 };
 const render=(kind:'memory'|'destination',mount:string)=>root.render(<QueryClientProvider client={client}><LifecycleReview key={mount} kind={kind} id="storage-failure"/></QueryClientProvider>);
 const note=async()=>{
  const field=document.querySelector('textarea:not([aria-hidden="true"])') as HTMLTextAreaElement;
  assert(field,'memory note field exists');
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(field,'Provider requests have stopped');
  field.dispatchEvent(new Event('input',{bubbles:true}));await settle();
 };
 try{
  render('memory','memory');await settle();button('Review Memory Hold').click();await settle();
  await note();check();await settle();button('Reconcile And Preserve Evidence').click();await settle();
  failBefore=true;button('Confirm Exact Command').click();await settle();
  assert(posts.length===0&&!localStorage.getItem(key(memoryPath)),'storage failure before dispatch sends and retains nothing');
  assert(document.body.textContent?.includes('No request was sent this time'),'pre-dispatch failure is explained accurately');
  assert(!document.body.textContent?.includes('Outcome unconfirmed'),'pre-dispatch failure is not called an unknown outcome');
  failBefore=false;check();await settle();button('Reconcile And Preserve Evidence').click();await settle();button('Confirm Exact Command').click();await settle();
  const retained=localStorage.getItem(key(memoryPath));
  assert(posts.length===1&&retained,'successful storage precedes the attempted POST');
  assert(document.body.textContent?.includes('Outcome unconfirmed')&&document.body.textContent?.includes('Exact command retained'),'lost response stays uncertain and locked');
  assert(!document.body.textContent?.includes('No request was sent this time'),'post-dispatch failure is never described as unsent');

  render('destination','destination');await settle();button('Review Destination Retirement').click();await settle();
  check();await settle();button('Approve Retirement Choice').click();await settle();button('Confirm Exact Command').click();await settle();
  assert(posts.length===2&&posts[1].url.endsWith('/approve'),'approval reached the server');
  assert(document.body.textContent?.includes('Outcome unconfirmed')&&!document.body.textContent?.includes('The decision was confirmed'),'a mismatched receipt remains uncertain');
  mismatchedApproval=false;failApprovalSave=true;button('Retry Exact Command').click();await settle();button('Confirm Exact Command').click();await settle();
  assert(posts.length===3&&JSON.stringify(posts[1].body)===JSON.stringify(posts[2].body),'only the exact approval was retried');
  const stored=JSON.parse(localStorage.getItem(key(destinationPath))!);
  assert(stored.body.commandKey===posts[1].body.commandKey&&!stored.approved,'original command survives failed post-response save');
  assert(document.body.textContent?.includes('The decision was confirmed')&&document.body.textContent?.includes('Exact command retained'),'verified receipt and local persistence failure are both visible');
  assert(!document.body.textContent?.includes('No request was sent this time')&&!document.body.textContent?.includes('Outcome unconfirmed'),'verified post-response failure is distinguished from both earlier cases');
 }finally{
  Storage.prototype.setItem=originalSetItem;root.unmount();client.clear();host.remove();globalThis.fetch=originalFetch;
  keys.forEach((k,i)=>{if(saved[i]===null)localStorage.removeItem(k);else localStorage.setItem(k,saved[i]!);});
 }
}

// A verified receipt remains authoritative when clearing browser storage fails,
// while the original command stays available for a deliberate retry or lookup.
export async function lifecycleReceiptRemovalFailureRegression():Promise<void>{
 const host=document.createElement('div');document.body.append(host);
 const root=createRoot(host),client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
 const originalFetch=globalThis.fetch,originalRemoveItem=Storage.prototype.removeItem;
 const origin=window.location.origin,scope=currentProductScope();
 const memoryPath='/api/local-memory/mutation-holds/removal-failure',destinationPath='/api/lifecycle/destinations/removal-failure';
 const key=(path:string)=>JSON.stringify(['lifecycle-command',origin,scope,path]);
 const keys=[key(memoryPath),key(destinationPath)],saved=keys.map(k=>localStorage.getItem(k));
 keys.forEach(k=>localStorage.removeItem(k));
 let failClear=false;
 const posts:Array<{url:string;body:any}>=[],json=(value:unknown)=>new Response(JSON.stringify(value),{status:200,headers:{'content-type':'application/json'}});
 Storage.prototype.removeItem=function(k:string){
  if(failClear&&keys.includes(k))throw new DOMException('Synthetic storage failure','SecurityError');
  return originalRemoveItem.call(this,k);
 };
 globalThis.fetch=async(input,init)=>{
  const url=String(input);
  if(init?.method==='POST'){
   const body=JSON.parse(String(init.body));posts.push({url,body});
   return json({id:'removal-failure',commandKey:body.commandKey,reviewSha256:body.reviewSha256,backendDrainEvidence:body.backendDrainEvidence,backendSha256:'d'.repeat(64),state:'reconciled'});
  }
  if(url.includes('/api/local-memory/mutation-holds/'))return json({hold:{id:'removal-failure',legacy:false,state:'unsettled',sha256:'a'.repeat(64)},reviewSha256:'b'.repeat(64),canReconcile:true,backendDrainEvidenceRequired:true});
  if(url.endsWith('/receipt'))return json({admissionId:'removal-failure',commandKey:'retire-key',reviewHash:'review-1',releasedSourcePins:false,retiredAt:'now'});
  if(url.includes('/api/lifecycle/destinations/'))return json({admissionId:'removal-failure',reviewHash:'review-1',state:'staged',stage:null,evidenceRevision:'evidence',references:['pin'],canReleaseSourcePins:false,preserveOnlyPermanent:true,globalRuntimeQuiescenceRequired:true,reservation:{custody:{checkpointId:'cut',sourceChatId:'chat',agentIds:['agent'],custodyId:'custody',intent:{executionId:'run',resourceStepId:'step',resourceGeneration:0}}}});
  throw Error('Unexpected request: '+url);
 };
 const render=(kind:'memory'|'destination',mount:string)=>root.render(<QueryClientProvider client={client}><LifecycleReview key={mount} kind={kind} id="removal-failure"/></QueryClientProvider>);
 try{
  render('memory','memory');await settle();button('Review Memory Hold').click();await settle();
  const field=document.querySelector('textarea:not([aria-hidden="true"])') as HTMLTextAreaElement;
  assert(field,'memory note field exists');
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(field,'Provider requests have stopped');
  field.dispatchEvent(new Event('input',{bubbles:true}));await settle();check();await settle();
  button('Reconcile And Preserve Evidence').click();await settle();failClear=true;button('Confirm Exact Command').click();await settle();
  const retained=localStorage.getItem(key(memoryPath));
  assert(posts.length===1&&retained,'verified result with failed removal retains original command');
  assert(document.body.textContent?.includes('The decision was confirmed')&&document.body.textContent?.includes('Exact command retained'),'confirmed result and local failure are visible');
  failClear=false;button('Retry Exact Command').click();await settle();button('Confirm Exact Command').click();await settle();
  assert(posts.length===2&&JSON.stringify(posts[0].body)===JSON.stringify(posts[1].body),'explicit retry uses identical original command');
  assert(!localStorage.getItem(key(memoryPath)),'matching receipt clears retained command after storage recovers');

  const pending={path:destinationPath,id:'removal-failure',action:'retire',body:{commandKey:'retire-key',expectedReviewHash:'review-1',releaseSourcePins:false,authorizeDeletedOwner:true}};
  localStorage.setItem(key(destinationPath),JSON.stringify(pending));
  render('destination','destination');await settle();button('Review Destination Retirement').click();await settle();
  failClear=true;button('Inspect Retirement Receipt').click();await settle();
  assert(localStorage.getItem(key(destinationPath))===JSON.stringify(pending),'failed receipt lookup cleanup preserves original command');
  assert(document.body.textContent?.includes('The decision was confirmed')&&document.body.textContent?.includes('Exact command retained'),'verified lookup distinguishes the local storage error');
  assert(posts.length===2,'receipt lookup sends no mutation');
  failClear=false;button('Inspect Retirement Receipt').click();await settle();
  assert(!localStorage.getItem(key(destinationPath))&&posts.length===2,'matching receipt lookup clears without replay after storage recovers');
 }finally{
  Storage.prototype.removeItem=originalRemoveItem;root.unmount();client.clear();host.remove();globalThis.fetch=originalFetch;
  keys.forEach((k,i)=>{if(saved[i]===null)localStorage.removeItem(k);else localStorage.setItem(k,saved[i]!);});
 }
}
