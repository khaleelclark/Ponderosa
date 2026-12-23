import {useState,type ReactNode} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {CssBaseline,ThemeProvider} from '@mui/material';
import type {WorkspaceDirectoryPageDto,WorkspacePreferencesDto} from '@ponderosa/core';
import {queryKeys} from '../../apps/web/src/queryKeys';
import {api} from '../../apps/web/src/api';
import {ApiRequestError} from '../../apps/web/src/api/types';
import {HomeView} from '../../apps/web/src/components/HomeView';
import {MobileNavigationProvider} from '../../apps/web/src/components/MobileNavigationContext';
import {MutationNotificationProvider} from '../../apps/web/src/components/MutationNotifications';
import {WorkspaceRefreshProvider,useWorkspaceRefresh} from '../../apps/web/src/components/WorkspaceRefreshContext';
import {WorkspaceSettingsView} from '../../apps/web/src/components/WorkspaceSettingsView';
import {BranchWorkspaceHeader} from '../../apps/web/src/components/branches/BranchWorkspaceHeader';
import type {BranchTab} from '../../apps/web/src/branchesRouting';
import {createPonderosaTheme} from '../../apps/web/src/theme';
import '../../apps/web/src/global.css';

const noop=()=>{};
function assert(value:unknown,message:string):asserts value{if(!value)throw Error(message);}
async function until(check:()=>unknown,message:string){
 const end=performance.now()+5000;
 while(performance.now()<end){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}
 assert(false,message);
}
const checkpoint=(label:string)=>(window as Window&{phase2UiCheckpoint?:(label:string)=>Promise<void>}).phase2UiCheckpoint?.(label);
function mount(){
 const host=document.createElement('main');host.style.cssText='position:fixed;inset:0;overflow:auto';document.body.append(host);
 const root=createRoot(host),client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 return {host,client,render(children:ReactNode){flushSync(()=>root.render(<ThemeProvider theme={createPonderosaTheme('light')}><CssBaseline/><QueryClientProvider client={client}><MutationNotificationProvider>{children}</MutationNotificationProvider></QueryClientProvider></ThemeProvider>));},
 close(){root.unmount();client.clear();host.remove();}};
}

export async function homeResourceRefreshMountedRegression(){
 const f=mount(),old=api.getWorkspaceDirectory;
 const empty={items:[],starredItems:[],history:{},activeCount:0} as unknown as WorkspaceDirectoryPageDto;
 let outcomes='cached',activeFailed=false,outcomesFailed=false,shared=false,outcomesReads=0,activeReads=0;
 let held:Promise<void>|undefined;
 api.getWorkspaceDirectory=(async (_kind,opts)=>{
  if(opts?.outcomes){
   outcomesReads++;if(held)await held;
   if(outcomesFailed)throw new ApiRequestError(503,'Outcome refresh refused');
   return {...empty,items:[{kind:'agent',agent:{id:'reader',title:outcomes+' outcome'},project:{id:'owner'},ownerConversation:{title:'Owner Chat'},health:{assignedWorkOutcome:{status:'completed'}}}]};
  }
  activeReads++;if(activeFailed)throw new ApiRequestError(503,'Active refresh refused');return empty;
 }) as typeof api.getWorkspaceDirectory;
 const connection={status:'live' as const,phaseEvidenceFresh:true,prolongedDisconnect:false};
 const Probe=()=>{shared=useWorkspaceRefresh().shared;return null;};
 const text=()=>f.host.textContent??'';
 const retry=(resource:string)=>f.host.querySelector<HTMLButtonElement>(`[aria-label="Retry ${resource}"]`);
 try{
  f.render(<WorkspaceRefreshProvider connection={connection}><Probe/><HomeView projects={[]} projectsLoaded engines={[]} enginesLoaded notifications={[]} notificationCounts={{openActionCount:0}} onNavigate={noop} onCreateProject={noop} onOpenInbox={noop}/></WorkspaceRefreshProvider>);
  await until(()=>text().includes('cached outcome')&&text().includes('Home summary loaded'),'Home initially shows cached outcome and resolved empty active agents');
  outcomesFailed=true;
  await f.client.refetchQueries({queryKey:queryKeys.workspaceDirectory.list('agent','',undefined,undefined,undefined,undefined,undefined,true,undefined),exact:true});
  await until(()=>retry('Recent Outcomes')&&text().includes('Home refresh failed'),'Isolated 503 has an affected-resource Retry and accurate summary');
  assert(text().includes('cached outcome')&&!text().includes('Home summary loaded')&&!shared,'Cached outcome remains usable without shared outage');
  await checkpoint('isolated-outcome-error');
  const before=outcomesReads,otherReads=activeReads,gate=Promise.withResolvers<void>();held=gate.promise;
  retry('Recent Outcomes')!.click();retry('Recent Outcomes')!.click();
  await until(()=>outcomesReads===before+1,'Retry starts the affected request');
  outcomes='recovered';outcomesFailed=false;gate.resolve();held=undefined;
  await until(()=>text().includes('recovered outcome')&&!retry('Recent Outcomes'),'Successful targeted Retry replaces data and clears feedback');
  assert(outcomesReads===before+1&&activeReads===otherReads,'Duplicate Retry joins the same request and leaves healthy resources alone');
  activeFailed=true;outcomesFailed=true;await f.client.refetchQueries();
  await until(()=>shared&&!retry('Active Agents')&&!retry('Recent Outcomes'),'Corroborated failures use the shared owner without local warning duplicates');
  activeFailed=false;await f.client.refetchQueries();
  await until(()=>text().includes('Home refresh failed')&&text().includes('recovered outcome'),'Partial recovery retains latest known data and failure status');
  outcomesFailed=false;await f.client.refetchQueries();
  await until(()=>!shared&&text().includes('Home summary loaded'),'Workspace clears the incident once both resources recover');
 }finally{f.close();api.getWorkspaceDirectory=old;}
}

export async function branchResponsiveHeaderMountedRegression(){
 const f=mount(),maxWidth=Math.min(innerWidth,1440);
 const resize=(window as Window&{resizeBranchHeaderViewport:(width:number)=>Promise<void>}).resizeBranchHeaderViewport;
 let change!:(value:{width:number;dirty:boolean;published:boolean;delayed:boolean;mode:string})=>void;
 const initial={width:maxWidth,dirty:true,published:true,delayed:false,mode:'busy'};
 function Harness(){
  const [state,set]=useState(initial),[tab,onTab]=useState<BranchTab>('chats');change=set;
  const count=state.mode==='unavailable'||state.mode==='loading'?undefined:{running:state.mode==='zero'?0:2,queued:state.mode==='zero'?0:4,waiting:state.mode==='zero'?0:3,retrying:0,stopping:0,needsAttention:0};
  return <div style={{width:state.width}}><MobileNavigationProvider onOpen={noop}><BranchWorkspaceHeader name="Owning workflow" tab={tab} published={state.published} dirty={state.dirty} runCounts={count} executionsUnavailable={state.delayed||state.mode==='unavailable'} onTab={onTab} onRun={noop} onReview={noop} onExport={noop} onUpdate={noop} onRename={noop}/></MobileNavigationProvider></div>;
 }
 const picker=()=>f.host.querySelector<HTMLButtonElement>('#branch-view-picker');
 const executionTab=()=>f.host.querySelector<HTMLButtonElement>('#branch-executions-tab');
 const menu=()=>document.querySelector('[role="menu"][aria-label="Workflow Views"]');
 const menuItem=(name:string)=>menu()?.querySelector<HTMLElement>(`[role="menuitem"][aria-label="${name}"]`);
 try{
  f.render(<Harness/>);
  await until(()=>executionTab(),'Measured 1440 or 390 viewport exposes the existing tab bar');
  assert(executionTab()?.getAttribute('aria-description')==='2 Running · 4 Queued · 3 Waiting','Wide navigation reports exact statuses');
  assert(f.host.querySelector('#branch-chats-tab[aria-selected="true"]')&&f.host.querySelector('h1')?.textContent==='Owning workflow','Nested Chat keeps its owner and selected tab');
  assert(f.host.querySelector('[aria-label="Editing"]')?.getBoundingClientRect().width,'Editing stays visible before resizing');
  assert(!picker()&&f.host.querySelectorAll('[role="tablist"]').length===1,'One measured navigation owner');
  await checkpoint('measured-branch-header');
  await resize(320);flushSync(()=>change({...initial,width:320}));assert(innerWidth===320,'Narrow layout uses the actual 320 px viewport');
  await until(picker,'320 layout folds navigation into a picker');
  assert(!executionTab()&&f.host.querySelector('[aria-label="Editing"]')?.getBoundingClientRect().width,'Narrow layout retains visible Editing without duplicate tabs');
  picker()!.click();
  await until(()=>menuItem('Executions'),'Executions can be opened from the narrow picker');
  const exact='2 Running · 4 Queued · 3 Waiting';
  assert(menuItem('Executions')?.getAttribute('aria-description')===exact&&menuItem('Executions')?.textContent?.includes(exact),'Narrow menu shows and describes exact run counts');
  assert(menuItem('Chats')?.getAttribute('aria-current')==='page','Picker represents the active Chat view');
  await checkpoint('narrow-views-count');
  menuItem('Executions')!.click();
  await until(()=>picker()?.getAttribute('aria-label')==='Workflow Views: Executions','Selecting Executions changes the active view');
  for(const [mode,label,delayed] of [['zero','0 Running',false],['loading','Run status loading…',false],['unavailable','Run status unavailable',false],['busy',exact+' · Updates delayed',true]] as const){
   flushSync(()=>change({...initial,width:320,mode,delayed,dirty:false,published:mode!=='loading'}));
   assert(picker()?.getAttribute('aria-description')===label,'Selected picker exposes '+label);
   assert(!f.host.querySelector('[aria-label="Editing"]'),'Clean baseline removes Editing');
   picker()!.click();await until(()=>menuItem('Executions'),'Status is available inside the picker');
   assert(menuItem('Executions')?.textContent?.includes(label),'Visual picker status is '+label);
   assert((menuItem('Executions')?.getAttribute('aria-disabled')==='true')===(mode==='loading'),'Unpublished workflow keeps execution unavailable for selection');
   await resize(maxWidth);flushSync(()=>change({...initial,width:maxWidth}));
   await until(()=>executionTab()&&!menu(),'Resizing while open returns to one tab owner and closes the detached menu');
   await resize(320);flushSync(()=>change({...initial,width:320}));
   await until(picker,'Subsequent narrow layout remains usable');
  }
 }finally{f.close();}
}

export async function browserVoiceSettingsMountedRegression(){
 const f=mount(),old=api.getWebPushStatus,fetch=window.fetch;
 f.client.setQueryDefaults(['assistant-status'],{staleTime:Infinity});
 f.client.setQueryData(['assistant-status'],{enabled:false,initialized:false});
 api.getWebPushStatus=async()=>{throw new ApiRequestError(503,'Push unavailable in voice fixture');};
 window.fetch=(input,init)=>{
  if(typeof input==='string'&&(init?.method??'GET')==='GET'&&['/api/computer-use','/api/workspace/capabilities'].includes(new URL(input,location.href).pathname)){
   return Promise.resolve(Response.json({error:'Settings service unavailable in voice fixture'},{status:503}));
  }
  return fetch(input,init);
 };
 const preferences={globalInstructions:'',fontFamily:'system',maxConcurrentAgentRuns:4,contextRolloverTokens:14000,contextRolloverWindowFraction:0.5,speech:{speed:1}} as WorkspacePreferencesDto;
 try{
  f.render(<WorkspaceSettingsView section="general" preferences={preferences} engines={[]} projects={[]} colorMode="light" onToggleColorMode={noop} onPreferences={noop} onSavePreferences={async()=>preferences}/>);
  const heading=[...f.host.querySelectorAll('h2')].find(node=>node.textContent==='Voice & Audio');
  assert(heading,'Voice & Audio uses the normal Settings group heading');
  const control=heading.closest<HTMLButtonElement>('button');assert(control,'Voice settings heading belongs to the real accordion');
  control.click();
  await until(()=>control.getAttribute('aria-expanded')==='true','Settings accordion opens');
  const slider=f.host.querySelector<HTMLInputElement>('input[aria-labelledby="browser-speech-speed"]');
  assert(slider&&f.host.querySelector('#browser-speech-speed')?.textContent==='Speaking speed','The Settings slider has the Speaking speed label');
  assert(slider.value==='1','Speaking speed reads the saved value');
  slider.scrollIntoView({block:'center'});
  await checkpoint('voice-settings');
 }finally{f.close();api.getWebPushStatus=old;window.fetch=fetch;}
}
