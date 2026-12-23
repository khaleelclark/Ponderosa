import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {AgentCreateForm} from '../../apps/web/src/components/AgentCreateDialog';
import {queryKeys} from '../../apps/web/src/queryKeys';
import {PublishingEffects} from '../../apps/web/src/components/branches/deployment-effects';
import {WorkflowInspector} from '../../apps/web/src/components/branches/WorkflowInspector';
import {useRef,useState} from 'react';
import {MutationNotificationProvider} from '../../apps/web/src/components/MutationNotifications';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Button,CssBaseline,ThemeProvider} from '@mui/material';
import type {BranchDefinition} from '@ponderosa/core';
import {WorkflowEditor} from '../../apps/web/src/components/branches/WorkflowEditor';
import {createPonderosaTheme} from '../../apps/web/src/theme';

const assert=(value:unknown,message:string)=>{if(!value)throw Error(message);};
const tick=()=>new Promise(resolve=>setTimeout(resolve,20));
async function until(read:()=>boolean,message:string){const end=performance.now()+8000;while(performance.now()<end){if(read())return;await tick();}throw Error(message);}
export async function workflowVisibleConnectionsRegression():Promise<void>{
 await import('../../apps/web/src/global.css');
 const host=document.createElement('main');host.id='main-content';host.style.cssText='position:fixed;inset:0';document.body.append(host);const root=createRoot(host);
 const script=(id:string,label:string)=>({id,label,kind:'script' as const,runtime:'node' as const,source:'process.stdout.write("done")',cwdRef:'workspace',timeoutMs:1000});
 const definition:BranchDefinition={schema:'ponderosa.branch.v1',name:'Visual regression',trigger:{kind:'manual'},entry:'inserted',steps:[script('existing','Existing Script'),script('inserted','Inserted Script')],controls:[],edges:[{id:'next',from:'inserted',to:'existing',on:'success'}],policy:{maxConcurrentExecutions:2,failure:{action:'stop'}}};
 const checkpoint=async(name:string)=>{await (window as Window&{phase2UiCheckpoint?:(name:string)=>Promise<void>}).phase2UiCheckpoint?.(name);};
 try{
  flushSync(()=>root.render(<ThemeProvider theme={createPonderosaTheme('light')}><CssBaseline/><div style={{height:44}}>Guided workflow</div><div style={{height:'calc(100vh - 44px)'}}><WorkflowEditor branchId="visual" chatId="" existing inspectorTarget={null} inspectorActive={false} onInspectorPane={()=>{}} definition={definition} bindings={{agents:{},directories:{workspace:'/unused'}}} agents={[]} contexts={[]} engines={[]} onDefinition={()=>{}} onBindings={()=>{}} onDraft={()=>{}} onChat={()=>{}} undoRedo={{canUndo:true,canRedo:false,onUndo(){},onRedo(){}}} canvasViews={new Map([['visual',{selected:'inserted'}]])} saveControl={<Button variant="contained">Save Workflow</Button>}/></div></ThemeProvider>));
  await until(()=>host.querySelectorAll('.react-flow__edge-path').length===2&&!host.querySelector('[aria-busy="true"]'),'Both actual graph connections finish layout');
  let previous='',stable=0;await until(()=>{const signature=Array.from(host.querySelectorAll('.react-flow__edge-path')).map(path=>path.getAttribute('d')).join('|')+Array.from(host.querySelectorAll('.react-flow__edgelabel-renderer > div')).map(label=>label.getAttribute('style')).join('|');stable=signature===previous&&!host.querySelector('[aria-busy="true"]')?stable+1:0;previous=signature;return stable>=8;},'Measured graph finishes its visible layout');
  const paths=Array.from(host.querySelectorAll<SVGPathElement>('.react-flow__edge-path'));
  const geometry=paths.map(path=>({path:path.getAttribute('d'),rect:path.getBoundingClientRect().toJSON(),svg:path.ownerSVGElement?.getBoundingClientRect().toJSON(),style:path.ownerSVGElement?{maxWidth:getComputedStyle(path.ownerSVGElement).maxWidth,overflow:getComputedStyle(path.ownerSVGElement).overflow}:null}));
  await checkpoint('workflow-connections');
  console.log('WORKFLOW_GEOMETRY',JSON.stringify(geometry));
  assert(paths.every(path=>path.getBoundingClientRect().height>1&&path.ownerSVGElement!.getBoundingClientRect().width>0),'Phone and desktop connections retain a visible coordinate SVG');
  const fit=host.querySelector<HTMLButtonElement>('button[aria-label="Fit Workflow"]');
  assert(fit&&!fit.disabled,'Fit remains available when the graph is arranged');
  if(fit){fit.click();try{await until(()=>{const terminal=host.querySelector<HTMLElement>('.react-flow__node-terminal'),canvas=host.querySelector<HTMLElement>('.react-flow');if(!terminal||!canvas)return false;const node=terminal.getBoundingClientRect(),view=canvas.getBoundingClientRect();return node.top>=view.top&&node.bottom<=view.bottom;},'Fit reveals the entire terminal above the toolbar');}catch(error){console.log('FIT_DIAGNOSTIC',JSON.stringify(Array.from(host.querySelectorAll('.react-flow,.react-flow__viewport,.react-flow__node-terminal')).map(node=>({classes:node.className,rect:node.getBoundingClientRect().toJSON(),style:node.getAttribute('style')}))));await checkpoint('workflow-fit-failure');throw error;}}
  await checkpoint('workflow-fit');
 }finally{root.unmount();host.remove();}
}


export async function agentCreationStableLabelsRegression():Promise<void>{
 const host=document.createElement('div');host.style.cssText='position:fixed;inset:0;overflow:auto;padding:16px';document.body.append(host);const root=createRoot(host),nativeFetch=globalThis.fetch;
 const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity,gcTime:Infinity},mutations:{retry:false}}});
 const project={id:'label-project',label:'Label regression',defaultEngine:'codex'} as any;
 const chat={id:'label-chat',projectId:project.id,title:'Context Chat',defaultEngine:'codex'} as any;
 const manager={id:'label-manager',projectId:project.id,conversationId:chat.id,title:'Manager'} as any;
 const engine={id:'codex',displayName:'Codex',authentication:'authenticated',intakeReady:true,enabled:true,installed:true,models:[],efforts:[]} as any;
 client.setQueryData(queryKeys.workspacePreferences.all,{engineDefaults:{}});
 client.setQueryData(queryKeys.agents.project(project.id),[manager]);
 client.setQueryData(queryKeys.conversations.project(project.id),[chat]);
 client.setQueryData(queryKeys.agents.presets(project.id),[]);
 globalThis.fetch=async()=>{throw Error('Creation initialization must use only controlled reads and never submit');};
 try{
  root.render(<QueryClientProvider client={client}><ThemeProvider theme={createPonderosaTheme('light')}><CssBaseline/><AgentCreateForm projects={[project]} engines={[engine]} fixedProjectId={project.id} initialManagerAgentId={manager.id} initialName="Named Agent" onCancel={()=>{}} onCreated={()=>{throw Error('No creation allowed');}}/></ThemeProvider></QueryClientProvider>);
  await until(()=>host.textContent?.includes('Manager')===true&&host.textContent?.includes('Codex')===true,'Creation values initialize');
  for(let frame=0;frame<12;frame++){
   await new Promise(resolve=>requestAnimationFrame(resolve));
   for(const label of host.querySelectorAll<HTMLElement>('.MuiInputLabel-root')){
    assert(getComputedStyle(label).transitionDuration==='0s','Populated labels cannot animate through their field values');
   }
  }
  await (window as Window&{phase2UiCheckpoint?:(name:string)=>Promise<void>}).phase2UiCheckpoint?.('creation-labels');
 }finally{root.unmount();client.clear();globalThis.fetch=nativeFetch;host.remove();}
}

export async function publishingEffectsFactsRegression():Promise<void>{
 const host=document.createElement('div');host.style.cssText='position:fixed;inset:0;overflow:auto;padding:16px';document.body.append(host);const root=createRoot(host);
 const notes=['Traversal preflight: estimated baseline 3 visits. Conditions or loops make the full count uncertain; check the configured 100 traversal limit before running.','Accepted executions keep their version and binding revision.','Persistent Agents belong to this Branch through their Chat. Their living history is preserved.','Detached bindings preserve Agents and user folders. Template Agents are created per invocation and deleted after cleanup.','Agents and Scripts use the host account’s authority. A human gate controls workflow order, not other host activity.'];
 try{
  root.render(<ThemeProvider theme={createPonderosaTheme('light')}><CssBaseline/><PublishingEffects notes={notes}/></ThemeProvider>);
  await until(()=>Boolean(host.querySelector('button')),'Publishing effects summary renders');
  host.querySelector<HTMLButtonElement>('button')!.click();
  await until(()=>Boolean(host.querySelector('.MuiCollapse-entered')),'Effects disclosure opens fully');
  assert(host.querySelectorAll('dt').length===9&&host.querySelectorAll('dd').length===9,'Each consequential effect is a labeled fact');
  assert(!host.querySelector('p'),'Expanded publishing effects contain no informational paragraphs');
  assert(host.textContent?.includes('100 · check before running')&&host.textContent.includes('Host account authority')&&host.textContent.includes('other host activity unaffected'),'Traversal and authority limits remain disclosed');
  for(const row of host.querySelectorAll('dt,dd')){const rect=row.getBoundingClientRect();assert(rect.left>=0&&rect.right<=innerWidth,'Effect rows stay inside the phone and desktop width');}
  await (window as Window&{phase2UiCheckpoint?:(name:string)=>Promise<void>}).phase2UiCheckpoint?.('publishing-effects-expanded');
 }finally{root.unmount();host.remove();}
}


export async function workflowMapExpansionRegression():Promise<void>{
 await import('../../apps/web/src/global.css');
 const host=document.createElement('main');host.style.cssText='position:fixed;inset:0;overflow:hidden';document.body.append(host);const root=createRoot(host),client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
 const views=new Map(),changes:unknown[]=[],actions:string[]=[];let setWidth:(width:number)=>void=()=>{};
 const initial:BranchDefinition={schema:'ponderosa.branch.v1',name:'Map regression',trigger:{kind:'manual'},entry:'step0',steps:Array.from({length:8},(_,i)=>({id:'step'+i,label:'Script '+i,kind:'script' as const,runtime:'node' as const,source:Array.from({length:20},()=>"console.log('retained');").join('\n'),cwdRef:'workspace',timeoutMs:1000})),controls:[],edges:Array.from({length:7},(_,i)=>({id:'edge'+i,from:'step'+i,to:'step'+(i+1),on:'success' as const})),policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}};
 function Harness(){const [definition,definitionChange]=useState(initial),[bindings,bindingsChange]=useState({agents:{},directories:{workspace:'/unused'}}),[width,widthChange]=useState(Math.min(innerWidth,1000));setWidth=widthChange;
  const [pane,setPane]=useState<'trigger'|'step'|'json'|'variables'>(),[target,setTarget]=useState<HTMLDivElement|null>(null);
  const focusOwner=useRef({}),restoredFocus=useRef<HTMLElement>();
  const write=(value:BranchDefinition)=>{changes.push(value);definitionChange(value)};
  return <QueryClientProvider client={client}><ThemeProvider theme={createPonderosaTheme('light')}><CssBaseline/><MutationNotificationProvider><button aria-label="Outside workflow">Navigation</button><div style={{width,height:560,display:"flex"}}><WorkflowInspector open={Boolean(pane)} pane={pane} focusOwner={focusOwner.current} restoredFocus={restoredFocus} fallbackFocus={()=>null} content={<div ref={setTarget} style={{height:"100%"}}/>}><WorkflowEditor inspectorPane={pane} onInspectorPane={setPane} inspectorTarget={target} inspectorActive={Boolean(pane)} definition={definition} bindings={bindings} contexts={[]} agents={[]} engines={[]} branchId="map" chatId="" existing onDefinition={write} onBindings={value=>{changes.push(value);bindingsChange(value as typeof bindings)}} onDraft={value=>{if(value.definition)write(value.definition);if(value.bindings)bindingsChange(value.bindings as typeof bindings)}} onChat={()=>{}} undoRedo={{canUndo:true,canRedo:true,onUndo:()=>actions.push('undo'),onRedo:()=>actions.push('redo')}} canvasViews={views} saveControl={<Button onClick={()=>actions.push('save')}>Save Workflow</Button>}/></WorkflowInspector></div></MutationNotificationProvider></ThemeProvider></QueryClientProvider>;
 }
 const visible=(element:Element|null)=>Boolean(element&&element.getBoundingClientRect().width&&element.getBoundingClientRect().height&&!element.closest('[inert],[aria-hidden="true"]')&&getComputedStyle(element).visibility!=='hidden');
 const click=(label:string)=>{const button=Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(b=>b.getAttribute('aria-label')===label&&visible(b));assert(button,label+' is reachable');button!.click()};
 const camera=()=>{const pane=host.querySelector<HTMLElement>('.react-flow')!,view=host.querySelector<HTMLElement>('.react-flow__viewport')!,matrix=new DOMMatrix(getComputedStyle(view).transform),zoom=matrix.a;return {zoom,x:(pane.clientWidth/2-matrix.e)/zoom,y:(pane.clientHeight/2-matrix.f)/zoom,width:pane.clientWidth,height:pane.clientHeight};};
 try{
  flushSync(()=>root.render(<Harness/>));await until(()=>host.querySelectorAll('.react-flow__node-workflow').length===8&&!host.querySelector('[aria-busy="true"]'),'Map finishes layout');await new Promise(r=>setTimeout(r,250));let previousLayout='',stableLayout=0;await until(()=>{const signature=Array.from(host.querySelectorAll<HTMLElement>('.react-flow__node')).map(n=>n.style.transform).join('|');stableLayout=signature===previousLayout&&!host.querySelector('[aria-busy="true"]')?stableLayout+1:0;previousLayout=signature;return stableLayout>=8;},'Measured world geometry settles before gestures');
  const pane=host.querySelector<HTMLElement>('.react-flow__pane')!,positions=Array.from(host.querySelectorAll<HTMLElement>('.react-flow__node')).map(n=>n.style.transform),start=camera();
  pane.dispatchEvent(new WheelEvent('wheel',{deltaY:260,bubbles:true,cancelable:true}));await until(()=>Math.abs(camera().y-start.y)>20,'Ordinary wheel pans');
  for(const key of ['Control','Meta']){document.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,[key==='Meta'?'metaKey':'ctrlKey']:true}));await tick();const before=camera();pane.dispatchEvent(new WheelEvent('wheel',{deltaY:key==='Meta'?100:-100,ctrlKey:key==='Control',metaKey:key==='Meta',clientX:100,clientY:100,bubbles:true,cancelable:true}));await until(()=>key==='Meta'?camera().zoom<before.zoom:camera().zoom>before.zoom,key+' wheel zooms');document.dispatchEvent(new KeyboardEvent('keyup',{key,bubbles:true}));await tick();}
  assert(changes.length===0,'Camera gestures never edit the draft');assert(JSON.stringify(positions)===JSON.stringify(Array.from(host.querySelectorAll<HTMLElement>('.react-flow__node')).map(n=>n.style.transform)),'Camera gestures never move graph nodes: '+JSON.stringify({before:positions,after:Array.from(host.querySelectorAll<HTMLElement>('.react-flow__node')).map(n=>n.style.transform)}));
  (host.querySelector('[aria-label="Select Script 0"]') as HTMLElement).click();await until(()=>visible(host.querySelector('[aria-label="Workflow inspector"]')),'Selected editor opens');await new Promise(r=>setTimeout(r,300));
  const settings=host.querySelector<HTMLElement>('[aria-label="Workflow inspector"]')!,form=settings.querySelector<HTMLElement>('[data-inspector-scroll]')!;
  const advanced=Array.from(settings.querySelectorAll<HTMLButtonElement>('.MuiAccordionSummary-root')).find(b=>b.textContent==='Advanced')!;advanced.click();await new Promise(r=>setTimeout(r,250));
  const label=Array.from(settings.querySelectorAll<HTMLLabelElement>('label')).find(l=>l.textContent?.startsWith('Working Directory'))!,field=document.getElementById(label.htmlFor) as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(field,'');field.dispatchEvent(new Event('input',{bubbles:true}));field.dispatchEvent(new FocusEvent('focusout',{bubbles:true}));await tick();
  form.scrollTop=Math.min(150,Math.max(0,form.scrollHeight-form.clientHeight));const retainedScroll=form.scrollTop,writes=changes.length;
  click('Expand Workflow');await until(()=>Boolean(field.closest('[inert]')),'Expanded editor is retained and inert');await new Promise(r=>setTimeout(r,300));
  const workspace=host.querySelector<HTMLElement>('[data-workflow-workspace]')!,flow=host.querySelector<HTMLElement>('.react-flow')!;assert(Math.abs(workspace.clientWidth-flow.clientWidth)<=1,'Expansion fills the real workspace without a reserved editor column');
  click('Undo');click('Redo');Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(b=>b.textContent==='Save Workflow')!.click();assert(actions.join(',')==='undo,redo,save','Original history and Save controls remain delegated');
  click('Zoom Out');await tick();
  const beforePan=camera(),setTimer=window.setTimeout;
  let endPan:(()=>void)|undefined;
  // XYFlow delivers wheel completion later with the transform captured at dispatch.
  window.setTimeout=(handler,delay,...args)=>{
   if(delay===150&&typeof handler==='function'){
    assert(!endPan,'Only one wheel completion is held');
    endPan=()=>handler(...args);
    return 0;
   }
   return setTimer(handler,delay,...args);
  };
  try{pane.dispatchEvent(new WheelEvent('wheel',{deltaY:400,bubbles:true,cancelable:true}));}
  finally{window.setTimeout=setTimer;}
  assert(endPan,'The real canvas wheel scheduled its completion');
  await until(()=>Math.abs(beforePan.y-camera().y)>20,'Wheel pan renders before collapse');
  const beforeCollapse=camera();
  click('Collapse Workflow');await until(()=>visible(settings),'Collapse restores the editor');
  const sameCenter=(view:ReturnType<typeof camera>)=>Math.abs(beforeCollapse.x-view.x)<1&&Math.abs(beforeCollapse.y-view.y)<1;
  await until(()=>sameCenter(camera())&&(innerWidth<900||camera().width<beforeCollapse.width),'The collapsed canvas settles at the visible world center before wheel completion');
  const resized=camera();
  endPan();
  await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
  const afterCollapse=camera();
  assert(settings.querySelector('[data-inspector-scroll]')===form&&document.getElementById(field.id)===field,'The same form and incomplete field survive');assert(field.value==='','Invalid draft retained');assert(advanced.getAttribute('aria-expanded')==='true','Advanced stays expanded');assert(Math.abs(form.scrollTop-retainedScroll)<=1,'Editor scroll retained: '+retainedScroll+' → '+form.scrollTop);assert(changes.length===writes,'Expand/collapse never writes or marks a draft dirty');assert(Math.abs(beforeCollapse.zoom-afterCollapse.zoom)<.001,'Collapse keeps zoom');assert(sameCenter(afterCollapse),'Collapse keeps visible world center where bounds allow: '+JSON.stringify({beforeCollapse,resized,afterCollapse}));
  if(innerWidth>=900){flushSync(()=>setWidth(680));await new Promise(r=>setTimeout(r,350));assert(settings.querySelector('[data-inspector-scroll]')===form&&field.value===''&&Math.abs(form.scrollTop-retainedScroll)<=1,'Dock to Drawer retains the form and editor scroll');flushSync(()=>setWidth(1000));await new Promise(r=>setTimeout(r,350));assert(settings.querySelector('[data-inspector-scroll]')===form&&field.value===''&&Math.abs(form.scrollTop-retainedScroll)<=1,'Drawer to Dock retains the form and editor scroll');assert(!host.querySelector('[aria-label="Outside workflow"]')?.closest('[aria-hidden="true"]'),'Docked editor never hides navigation from accessibility');assert(!flow.closest('[aria-hidden="true"]'),'Docked editor never hides the canvas from accessibility');}
  click('Expand Workflow');await until(()=>!visible(settings),'Workflow expands');
  const switchView=(view:string)=>Array.from(host.querySelectorAll<HTMLButtonElement>('[aria-label="Workflow view"] button')).find(button=>button.textContent===view)!.click();
  switchView('Outline');await until(()=>visible(host.querySelector('[aria-label="Workflow Outline"]')),'Outline shares the expanded workspace');
  assert(host.querySelector('[aria-label="Workflow Outline"] [aria-pressed="true"]')?.textContent?.startsWith('Script 0'),'Outline retains the Canvas selection');
  switchView('Canvas');await until(()=>visible(flow),'Canvas is visible after switching back');
  flow.closest('[aria-label="Workflow Canvas"]')!.querySelector('[aria-label="Collapse Workflow"]')!.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
  await until(()=>visible(settings),'Escape collapses back to the existing inspector');
  await (window as Window&{phase2UiCheckpoint?:(name:string)=>Promise<void>}).phase2UiCheckpoint?.('workflow-map-final-mounted');
 }finally{root.unmount();client.clear();host.remove();}
}
