import assert from 'node:assert/strict';
import test from 'node:test';
import '../shared/web-typescript-loader.mjs';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
const {BranchNotifications,BranchNotificationsProvider,useBranchNotifications}=await import('../../apps/web/src/components/branches/BranchNotifications.tsx');
const {BranchHome}=await import('../../apps/web/src/components/branches/BranchHome.tsx');
const {branchHomeItems,useBranchHome}=await import('../../apps/web/src/hooks/useBranchHome.ts');
const {queryKeys}=await import('../../apps/web/src/queryKeys.ts');
const provider=(children,navigate=()=>true)=>React.createElement(BranchNotificationsProvider,{route:{tab:'workflow'},navigate,onDestination(){}},children);
const props={engines:[],enginesLoaded:true,onRetryEngines(){},onNavigate(){},onCreate(){},onCreateVisibility(){},onExample(){},onImport(){},creating:false};
const execution=(id,state='running')=>({id,branchId:'outside-sidebar',branchName:'Workflow outside the filtered sidebar',state,createdAt:'2026-10-23T12:00:00Z',updatedAt:'2026-10-23T12:00:00Z',operational:{state,label:state==='waiting_human'?'Waiting for approval':state[0].toUpperCase()+state.slice(1)}});
const home=()=>({observedAt:'2026-10-23T12:00:00Z',workflowCount:150,activeExecutionCount:120,openActionCount:55,branchNames:{'outside-sidebar':'Workflow outside the filtered sidebar'},activeExecutions:{items:[execution('run-one')],nextCursor:'active-next'},recentOutcomes:{items:['completed','failed','canceled','skipped','merged'].map(state=>execution(state,state)),nextCursor:'outcome-next'},attention:{items:[{id:'approval',branchId:'outside-sidebar',kind:'decision',status:'open',severity:'attention',title:'Approve this step',body:'Approval is required',createdAt:'2026-10-23T12:00:00Z'}]}});
function fixture(){
 const client=new QueryClient({defaultOptions:{queries:{retry:false,retryOnMount:false,refetchOnMount:false,gcTime:Infinity}}});
 const set=(section,data)=>client.setQueryData(queryKeys.branchesHome.section(section),{pages:[data],pageParams:[undefined]});
 const render=()=>renderToStaticMarkup(React.createElement(QueryClientProvider,{client},React.createElement(BranchHome,props)));
 const fail=(section,extra={})=>client.getQueryCache().find({queryKey:queryKeys.branchesHome.section(section)}).setState({status:'error',error:new Error('HTTP 503'),fetchStatus:'idle',...extra});
 return {client,set,render,fail};
}

test('workflow Home puts approvals in attention and progressing runs in Working Now',t=>{
 const f=fixture();t.after(()=>f.client.clear());f.set('active',home());f.set('outcomes',home());const html=f.render();
 assert.match(html,/Across your workflows/);assert.match(html,/>55</);
 assert.match(html,/Execution run-one/);assert.doesNotMatch(html,/Execution run-two|Waiting for approval/);
 for(const state of ['Completed','Failed','Canceled','Skipped','Merged'])assert.match(html,new RegExp(`>${state}<`));
 assert.doesNotMatch(html,/No runs are progressing|loaded workflow directory|Start your first workflow|No Agents/);
 assert.match(html,/Load More Active Executions/);assert.match(html,/Load More Outcomes/);assert.match(html,/View All/);assert.match(html,/data-home-attention="approval"/);assert.match(html,/Approval is required/);
 assert.match(html,/Workflows without Agent steps are available/);
});

test('Home distinguishes loading and initial failure from valid zero and preserves cached cards on refresh failure',t=>{
 const f=fixture();t.after(()=>f.client.clear());let html=f.render();assert.match(html,/Loading Home summary/);assert.doesNotMatch(html,/Nothing currently needs your attention|No runs are progressing/);
 f.fail('active');f.fail('outcomes');html=f.render();assert.match(html,/Active Executions Could Not Be Loaded/);assert.match(html,/Unavailable/);assert.doesNotMatch(html,/Nothing currently needs your attention|No runs are progressing/);
 f.set('active',home());f.set('outcomes',home());f.fail('active');html=f.render();assert.match(html,/Active Executions Unavailable/);assert.match(html,/Execution run-one/);assert.match(html,/Retry Active Executions/);
 f.set('active',home());f.fail('outcomes',{fetchMeta:{fetchMore:{direction:'forward'}}});html=f.render();assert.match(html,/Next page unavailable · current results retained/);assert.doesNotMatch(html,/Home could not refresh/);assert.match(html,/Execution run-one/);assert.match(html,/Retry Next Page/);
 const empty=home();empty.workflowCount=0;empty.activeExecutionCount=0;empty.openActionCount=0;empty.activeExecutions={items:[]};empty.recentOutcomes={items:[]};empty.attention={items:[]};f.set('active',empty);f.set('outcomes',empty);html=f.render();assert.match(html,/Start your first workflow/);assert.match(html,/Try an example/);assert.match(html,/New Workflow/);assert.match(html,/Import Workflow/);assert.match(html,/Nothing currently needs your attention/);assert.match(html,/No runs are progressing right now/);assert.doesNotMatch(html,/could not|Retry Next Page|Load More/);
});

test('an unfinished progress search distinguishes an unchecked window from an exhausted collection',t=>{
 const f=fixture();t.after(()=>f.client.clear());
 const page=home();page.activeExecutions={items:[],nextCursor:'next-window',moreToCheck:true};
 f.set('active',page);f.set('outcomes',home());
 const html=f.render();
 assert.match(html,/Older runs still need to be checked/);assert.match(html,/Check Older Runs/);
 assert.doesNotMatch(html,/No runs are progressing right now|Load More Active Executions/);
});

test('one section may fail or remain pending without claiming the other section is empty',t=>{
 const f=fixture();t.after(()=>f.client.clear());f.set('active',home());let html=f.render();
 assert.match(html,/Execution run-one/);assert.match(html,/Loading recent outcomes/);assert.doesNotMatch(html,/Finished workflow executions will appear/);
 f.fail('outcomes');html=f.render();assert.match(html,/Recent Outcomes Unavailable/);assert.match(html,/HTTP 503/);assert.match(html,/Home summary could not be fully loaded/);assert.match(html,/Execution run-one/);assert.doesNotMatch(html,/Finished workflow executions will appear/);
 f.set('outcomes',home());f.client.removeQueries({queryKey:queryKeys.branchesHome.section('active')});html=f.render();assert.match(html,/Loading active executions/);assert.doesNotMatch(html,/No runs are progressing/);
 f.fail('active');html=f.render();assert.match(html,/Active Executions Unavailable/);assert.doesNotMatch(html,/No runs are progressing/);assert.match(html,/>Completed</);
});

test('explicit pagination deduplicates execution IDs rather than grouping multiple runs of one workflow',()=>{
 const first=home(),next=home();next.activeExecutions.items=[execution('run-one','failed'),execution('run-three')];
 assert.deepEqual(branchHomeItems([first,next],'activeExecutions').map(row=>row.id),['run-one','run-three']);
 assert.equal(branchHomeItems([first,next],'activeExecutions')[0].state,'running','A stale overlapping page must not replace the newest first-page status');
 assert.deepEqual(branchHomeItems(undefined,'recentOutcomes'),[]);
});

test('both Home sections share their initial request and Retry joins in-flight work; each Load more uses its own cursor',async t=>{
 const f=fixture();t.after(()=>f.client.clear());let query;
 function Probe(){query=useBranchHome();return null}
 const render=()=>renderToStaticMarkup(React.createElement(QueryClientProvider,{client:f.client},React.createElement(Probe)));
 let release,started,calls=[];const pending=new Promise(resolve=>release=resolve),requestStarted=new Promise(resolve=>started=resolve),original=globalThis.fetch;
 globalThis.fetch=async url=>{calls.push(String(url));started();await pending;const page=home();if(String(url).includes('activeCursor='))page.activeExecutions={items:[execution('run-three')]};if(String(url).includes('outcomeCursor='))page.recentOutcomes={items:[execution('older','failed')]};return new Response(JSON.stringify(page),{headers:{'content-type':'application/json'}})};
 t.after(()=>{globalThis.fetch=original});render();const first=query.active.refetch({cancelRefetch:false}),second=query.outcomes.refetch({cancelRefetch:false}),again=query.active.refetch({cancelRefetch:false});
 await requestStarted;assert.deepEqual(calls,['/api/branches/home?activeScope=working']);release();await Promise.all([first,second,again]);render();
 assert.equal(query.active.hasNextPage,true);assert.equal(query.outcomes.hasNextPage,true);
 await query.active.fetchNextPage({cancelRefetch:false});await query.outcomes.fetchNextPage({cancelRefetch:false});
 assert.deepEqual(calls,['/api/branches/home?activeScope=working','/api/branches/home?activeScope=working&activeCursor=active-next','/api/branches/home?activeScope=working&outcomeCursor=outcome-next']);render();assert.equal(query.active.hasNextPage,false);assert.equal(query.outcomes.hasNextPage,false);
});

test('provider attention uses the existing settings destination without trying to open its old Chat',t=>{
 const f=fixture();t.after(()=>f.client.clear());let actions;const routes=[];
 function Probe(){actions=useBranchNotifications();return null}
 renderToStaticMarkup(React.createElement(QueryClientProvider,{client:f.client},provider(React.createElement(Probe),route=>{routes.push(route);return true;})));
 const priorWindow=globalThis.window;t.after(()=>{globalThis.window=priorWindow});globalThis.window={history:{state:{branchesIndex:0}}};
 actions.openNotification({id:'sign-in',kind:'operational',branchId:'b',projectId:'old-project',conversationId:'deleted-chat',action:{kind:'open_settings',targetId:'codex'}});
 assert.deepEqual(routes,[{tab:'workflow',global:'providers'}]);
});


test('notification icon names zero, ordinary and capped unread badges without losing the exact count',t=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity,gcTime:Infinity}}});t.after(()=>client.clear());
 for(const count of [0,7,100]){
  client.setQueryData(queryKeys.notifications.all,{items:[],unacknowledgedActionCount:count,unreadUpdateCount:0});
  const html=renderToStaticMarkup(React.createElement(QueryClientProvider,{client},provider(React.createElement(BranchNotifications))));
  const badge=html.match(/<span[^>]*class="[^"]*MuiBadge-badge[^"]*"[^>]*>([^<]*)<\/span>/);
  assert.ok(badge,'Existing badge presentation is retained');assert.equal(badge[1],count>99?'99+':count?String(count):'');
  assert.ok(html.includes('aria-label="Branches notifications'+(count?', '+count+' unread'+(count>99?' (99+ shown)':''):'')+'"'));
 }
});
