import {openSelect} from '../shared/mounted-controls';
// Deferred browser regression source; no new runner or execution.
import {createRoot} from 'react-dom/client';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {ImportedCommunications} from '../../apps/web/src/components/ImportedCommunications';
import {PostImportAccessReview} from '../../apps/web/src/components/PostImportAccessReview';
import {api} from '../../apps/web/src/api';
import {queryKeys} from '../../apps/web/src/queryKeys';
import {AgentWorkTechnicalDetails} from '../../apps/web/src/components/AgentWorkInspector';
import type {AgentWorkItemDto} from '@ponderosa/core';
const assert=(value:unknown,message:string)=>{if(!value)throw new Error(message);};
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
export async function postImportBrowserReviewRegression():Promise<void>{
 const original={getWorkspacePreferences:api.getWorkspacePreferences,getAgent:api.getAgent,getConversation:api.getConversation,getSavedBrowserAccess:api.getSavedBrowserAccess,getBrowserAgentPreference:api.getBrowserAgentPreference,listBrowserProfiles:api.listBrowserProfiles,setSavedBrowserAccess:api.setSavedBrowserAccess,updateBrowserAgentPreference:api.updateBrowserAgentPreference};
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host),client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 api.getWorkspacePreferences=async()=>({} as Awaited<ReturnType<typeof api.getWorkspacePreferences>>);
 api.getAgent=async()=>({agent:{id:'imported',title:'Imported Agent'}} as Awaited<ReturnType<typeof api.getAgent>>);
 api.getConversation=async()=>({conversation:{id:'new-chat',title:'New Chat'}} as Awaited<ReturnType<typeof api.getConversation>>);
 const writes:unknown[]=[];let allowed=false,done=0;let releaseAccess!:()=>void;const accessGate=new Promise<void>(resolve=>releaseAccess=resolve);
 const profileName='Destination profile with a deliberately long readable name that must wrap in the selected field';
 api.getSavedBrowserAccess=async()=>({agentIds:allowed?['imported']:[]});
 api.getBrowserAgentPreference=async()=>({projectId:'destination',agentId:'imported',mode:'disposable',updatedAt:'now'});
 api.listBrowserProfiles=async()=>[{id:'local-profile',projectId:'destination',name:profileName,createdAt:'now',updatedAt:'now'}];
 api.setSavedBrowserAccess=async(owner,agentId,value)=>{writes.push({owner,agentId,allowed:value});await accessGate;allowed=value;return {agentIds:value?[agentId]:[]};};
 api.updateBrowserAgentPreference=async(owner,agentId,input)=>{writes.push({owner,agentId,...input});return {projectId:owner,agentId,...input,updatedAt:'now'};};
 try{
  root.render(<QueryClientProvider client={client}><PostImportAccessReview result={{rootAgentId:'imported',agentIds:['imported'],accessSettingsToReview:[{agentId:'imported',conversationId:'new-chat',source:{restrictedCapabilityIds:[],savedBrowserAllowed:true,browserMode:'trusted',sourceProfileName:'Foreign source profile'}}]}} onDone={()=>{done++;}}/></QueryClientProvider>);
  for(let index=0;index<6;index++)await tick();
  assert(writes.length===0,'imported suggestions must not mutate destination grants or profiles');
  const doneButton=Array.from(host.querySelectorAll('button')).find(button=>button.textContent==='Done')!;
  assert(Array.from(host.querySelectorAll('button')).filter(button=>button.textContent==='Done').length===1&&Boolean(doneButton.compareDocumentPosition(host.querySelector('.MuiPaper-root')!)&Node.DOCUMENT_POSITION_FOLLOWING),'one completion action precedes the optional settings cards');
  const apply=Array.from(host.querySelectorAll('button')).find(button=>button.textContent==='Apply Saved-Browser Choice')!;
  assert(apply.disabled,'applying access requires an explicit choice');
  openSelect(host.querySelector('[role=combobox]'));await tick();
  const allow=Array.from(document.querySelectorAll('[role=option]')).find(option=>option.textContent==='Allow') as HTMLElement;
  allow.click();for(let index=0;index<3;index++)await tick();doneButton.click();await tick();
  assert(document.body.textContent?.includes('Unapplied Settings')&&done===0&&writes.length===0,'top Done preserves dirty confirmation without applying choices');
  (Array.from(document.querySelectorAll('button')).find(button=>button.textContent==='Keep Editing')!).click();await tick();
  apply.click();for(let index=0;index<3;index++)await tick();assert(doneButton.disabled,'top Done stays disabled during a manual permission write');releaseAccess();for(let index=0;index<4;index++)await tick();
  assert(writes.length===1&&JSON.stringify(writes[0]).includes('"agentId":"imported"'),'explicit access choice targets the mapped imported Agent');
  assert(!writes.some(write=>JSON.stringify(write).includes('Foreign source profile')),'foreign profile labels never become destination IDs');
  const profileSelect=host.querySelectorAll<HTMLElement>('[role=combobox]')[1];openSelect(profileSelect);await tick();
  (Array.from(document.querySelectorAll('[role=option]')).find(option=>option.textContent===profileName) as HTMLElement).click();for(let index=0;index<3;index++)await tick();
  assert(profileSelect.textContent?.includes(profileName)&&getComputedStyle(profileSelect).whiteSpace==='normal'&&getComputedStyle(profileSelect).overflowWrap==='anywhere','the full selected destination profile can wrap: '+JSON.stringify({text:profileSelect.textContent,connected:profileSelect.isConnected,whiteSpace:getComputedStyle(profileSelect).whiteSpace,overflowWrap:getComputedStyle(profileSelect).overflowWrap}));
  doneButton.click();await tick();(Array.from(document.querySelectorAll('button')).find(button=>button.textContent==='Discard Choices')!).click();await tick();
  assert(done===1&&writes.length===1,'explicit discard finishes without applying the selected destination profile');
  client.setQueryData(queryKeys.workspacePreferences.all,{managedBrowserEnabled:false});
  for(let index=0;index<6;index++)await tick();
  assert(!host.querySelector('[role=combobox]'),'off mode removes both browser write selectors');
  assert(!Array.from(host.querySelectorAll('button')).some(button=>button.textContent?.startsWith('Apply')),'off mode removes browser write actions');
  assert(host.textContent?.includes('Foreign source profile')&&host.textContent?.includes('Destination: saved access allowed'),'off mode retains source and destination evidence');
  assert(writes.length===1,'off-mode projection causes no write');
 }finally{releaseAccess();root.unmount();client.clear();host.remove();Object.assign(api,original);}
}

export async function importedAgentProvenanceRegression():Promise<void>{
 const originalFetch=globalThis.fetch,host=document.createElement('div');document.body.append(host);
 const root=createRoot(host),client=new QueryClient({defaultOptions:{queries:{retry:false}}});let legacy=false,writes=0,messageCount:number|undefined,reviewedDataState:string|undefined;
 const operationId='import-operation-'+('b'.repeat(120));
 globalThis.fetch=async(input,init)=>{
  if(init?.method&&init.method!=='GET')writes++;
  assert(String(input).includes('/api/agents/imported/imported-communications?'),'only the owning Agent history route is requested');
  return new Response(JSON.stringify({source:'',importedAt:'',messages:[],artifacts:[],hasMore:false,...(messageCount===undefined?{}:{messageCount}),...(legacy?{}:{importProvenance:{actorScope:'user:local-operator',agentTitle:'Reusable expert',agentCount:2,...(reviewedDataState?{reviewedDataState}:{}),sourceLabel:'Synthetic source / Reusable expert',destinationChatId:'destination-chat',destinationChatTitle:'Reviewed destination',createdAt:'2026-11-07T13:00:00.000Z',creationOperationId:'canonical-creation',requestId:'actual-request',operationId}}),unexpectedPortableData:'DO_NOT_RENDER_TEST_VALUE'}),{status:200,headers:{'content-type':'application/json'}});
 };
 const render=(key:string)=>root.render(<QueryClientProvider client={client}><ImportedCommunications key={key} agentId="imported"/></QueryClientProvider>);
 const settle=async()=>{for(let i=0;i<6;i++)await tick();};
 const open=()=>Array.from(host.querySelectorAll('button')).find(button=>button.textContent==='Imported History')!.click();
 try{
  render('current');await settle();open();await settle();
  const record=host.querySelector('[aria-label="Import Record"]')!;
  assert(record.textContent?.includes('Cause: Import request')&&record.textContent?.includes('Imported by: You (local operator)')&&record.textContent?.includes('Source: Synthetic source / Reusable expert')&&record.textContent?.includes('Imported into: Reviewed destination'),'empty historical messages retain the actual triggering import request, actor/source/destination');
  assert(host.textContent?.includes('Status: Agent records created')&&host.textContent?.includes('Imported Agent: Reusable expert')&&host.textContent?.includes('Agent records in this import: 2'),'the record states what was imported and scopes status to Agent records');
  assert(host.textContent?.includes('Message history: Not available in the retained record')&&!host.textContent?.includes('No message history was included'),'unavailable history never invents exclusion or zero messages');
  const details=record.querySelector('details')!;assert(!details.open,'technical import IDs are optional');details.querySelector('summary')!.click();await tick();
  assert(details.textContent?.includes(operationId)&&details.textContent?.includes('actual-request')&&details.textContent?.includes('canonical-creation'),'the exact operation/request/creation chain remains inspectable');
  const bounds=record.getBoundingClientRect();assert(bounds.left>=0&&bounds.right<=window.innerWidth+1,'full import identifiers wrap within the viewport');
  assert(!host.textContent?.includes('DO_NOT_RENDER_TEST_VALUE'),'the surface never dumps unselected portable fields');
  messageCount=0;client.clear();render('zero-history');await settle();open();await settle();assert(host.textContent?.includes('No message history was included in the retained archive'),'known empty retained archive is explained');
  messageCount=12;client.clear();render('empty-page');await settle();open();await settle();assert(host.textContent?.includes('12 messages included in the retained archive')&&host.textContent?.includes('No messages on this page.')&&!host.textContent?.includes('No message history was included'),'empty current page does not erase retained history');
  for(const [state,label] of [['applying','Still applying'],['incomplete','Incomplete'],['completed','Completed']]){reviewedDataState=state;client.clear();render(state);await settle();open();await settle();assert(host.textContent?.includes('Reviewed data application: '+label)&&host.textContent?.includes('Status: Agent records created'),'reviewed data state stays separate from record creation');}
  reviewedDataState=undefined;messageCount=undefined;
  legacy=true;client.clear();render('legacy');await settle();open();await settle();
  assert(host.textContent?.includes('No import record is available.')&&!host.textContent?.includes('Imported by: You'),'missing old provenance is not invented');
  assert(writes===0,'reading import provenance never resubmits an import or changes access');
 }finally{root.unmount();client.clear();host.remove();globalThis.fetch=originalFetch;}
}

export async function messageCauseAndResultRegression():Promise<void>{
 const original=api.getAgentWorkItemDetails,host=document.createElement('div');document.body.append(host);
 const root=createRoot(host),client=new QueryClient({defaultOptions:{queries:{retry:false}}});let calls=0,legacy=false;
 api.getAgentWorkItemDetails=async(project,kind,id,scope)=>{calls++;assert(project==='project'&&kind==='run'&&id==='recorded-run'&&scope?.conversationId==='chat','Details retains its exact existing scope');return {projectId:project,itemId:'run:'+id,recordId:id,details:[{label:'Payload',value:'OPTIONAL_RAW_DETAILS'}],...(legacy?{}:{messageTrace:{inputs:[{activationId:'wake-one',communicationEventId:'input-one',createdAt:'2026-11-07T12:59:59.000Z',sender:'You (local operator)',recipient:'Worker',text:'First requested check'},{activationId:'wake-two',communicationEventId:'input-two',createdAt:'2026-11-07T13:00:02.000Z',sender:'User',recipient:'Worker',text:'Second requested check'}],runIds:['recorded-run'],replies:[{communicationEventId:'reply-one',messageId:'message-one',runId:'recorded-run',sender:'Worker',createdAt:'2026-11-07T13:00:00.000Z',text:'First published answer'},{communicationEventId:'reply-two',messageId:'message-two',runId:'recorded-run',sender:'Worker',createdAt:'2026-11-07T13:00:01.000Z',text:'Second published answer'}]}})};};
 const item:AgentWorkItemDto={id:'run:recorded-run',recordId:'recorded-run',referenceIds:['recorded-run'],kind:'run',state:'completed',title:'Worker Run',summary:'The Run finished.',agentIds:['worker'],relatedItemIds:['activation:wake-one','activation:wake-two'],createdAt:'2026-11-07T13:00:00.000Z',updatedAt:'2026-11-07T13:00:01.000Z'};
 const render=(key:string)=>root.render(<QueryClientProvider client={client}><AgentWorkTechnicalDetails key={key} projectId="project" conversationId="chat" item={item}/></QueryClientProvider>);
 const settle=async()=>{for(let i=0;i<6;i++)await tick();};
 try{
  render('current');await settle();assert(calls===0,'record expansion remains the existing lazy boundary');host.querySelector('summary')!.click();await settle();
  const visible=host.innerText;assert(visible.includes('Cause: Message from You (local operator)')&&visible.includes('First requested check')&&visible.includes('Second requested check'),'both canonical incoming causes are readable without JSON');assert(visible.includes(new Date('2026-11-07T12:59:59.000Z').toLocaleString())&&visible.includes(new Date('2026-11-07T13:00:02.000Z').toLocaleString()),'actual received times remain visible, including an input later than the Run publications');
  assert(visible.includes('First published answer')&&visible.includes('Second published answer')&&visible.includes('Individual message pairing is not recorded'),'all Run publications remain visible without inventing one-to-one replies');
  assert(!visible.includes('OPTIONAL_RAW_DETAILS'),'technical payloads are optional to the plain trail');
  for(const details of host.querySelectorAll('details'))if(details!==host.firstElementChild)assert(!details.open,'technical IDs begin behind disclosures');
  const reply=Array.from(host.querySelectorAll('details')).find(d=>d.querySelector('summary')?.textContent==='Reply identifiers')!;reply.querySelector('summary')!.click();await tick();assert(reply.innerText.includes('reply-one')&&reply.innerText.includes('message-one')&&reply.innerText.includes('recorded-run'),'specific publication, projected message and canonical Run are visibly connected');
  const bounds=host.querySelector('[aria-label="Message Cause And Result"]')!.getBoundingClientRect();assert(bounds.left>=0&&bounds.right<=window.innerWidth+1,'plain facts/identifiers stay within phone and desktop widths');
  legacy=true;client.clear();render('legacy');await settle();host.querySelector('summary')!.click();await settle();assert(!host.querySelector('[aria-label="Message Cause And Result"]')&&!host.innerText.includes('First requested check'),'missing old causes are not invented or inherited from a different record');
  assert(calls===2,'only two explicit existing Details reads occur');
 }finally{root.unmount();client.clear();host.remove();api.getAgentWorkItemDetails=original;}
}
