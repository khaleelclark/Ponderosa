import assert from 'node:assert/strict';
import test from 'node:test';
import '../shared/web-typescript-loader.mjs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { summarizeWorkspaceActivity } from '@ponderosa/core';
const { agentStatusPresentation } = await import('../../apps/web/src/agents.ts');
const { SidebarActivityBadge } = await import('../../apps/web/src/components/SidebarActivityBadge.tsx');
const { SidebarResourceRow } = await import('../../apps/web/src/components/SidebarResourceRow.tsx');

const render = props => renderToStaticMarkup(React.createElement(SidebarActivityBadge, props));
test('individual Agent status is concise for every canonical phase, unknown and stale evidence', () => {
  for (const [health, label] of [
    [{ status: 'running', executionId: 'run' }, 'Working'],
    [{ status: 'running' }, 'Waiting'],
    [{ status: 'needs_decision' }, 'Needs your review'],
    [{ status: 'compacting' }, 'Recovering'],
    [{ status: 'blocked',reason:'context_recovery_required' }, 'Cannot Respond Yet'],
    [{ status: 'blocked',reason:'context_recovery_cleanup' }, 'Connecting'],
    [{ status: 'failed', reason: 'private_diagnostic_code' }, 'Error'],
    [{ status: 'idle' }, 'Idle'],
    [undefined, 'Unknown'],
  ]) {
    for (const fresh of [true, false]) {
      const html = render({ agent: { title: 'Boston', health }, activity: summarizeWorkspaceActivity([health], '2026-10-23T12:00:00Z'), fresh });
      assert.ok(html.includes(`aria-label="Boston · ${label}${fresh ? '' : ' · Status Updates Delayed'}"`), label);
      assert.doesNotMatch(html, /Last confirmed|2026-10-23|private_diagnostic_code|0 waiting|1 working/);
    }
  }
});

test('background commands are Working in shared status and a labeled dot in the sidebar', () => {
  const health = { status: 'waiting', reason: 'waiting_on_background_tasks' };
  const presentation = agentStatusPresentation(health);
  assert.equal(presentation.status, 'working');
  assert.equal(presentation.label, 'Working');
  for (const detail of [presentation.accessibleLabel, presentation.detail]) {
    assert.match(detail, /Background command still running/);
  }
  const activity = summarizeWorkspaceActivity([health]);
  assert.equal(activity.status, 'working');
  assert.equal(activity.runningCount, 1);
  assert.equal(activity.waitingCount, 0);
  const html = render({ agent: { title: 'Boston', health }, fresh: true });
  assert.match(html, /aria-label="Boston · Working; Background command still running"/);
  assert.match(html, /data-agent-status="working"/);
  assert.doesNotMatch(html, />Working</, 'the tight row displays the dot alone');
});

test('one-member groups retain aggregate counts instead of becoming Agent tooltips', () => {
  const html = render({ activity: summarizeWorkspaceActivity([{ status: 'running', executionId: 'run' }], '2026-10-23T12:00:00Z'), fresh: true });
  assert.match(html, /1 working, 0 waiting/);
  assert.match(html, /Last confirmed 2026-10-23/);
});

test('row navigation and status have separate tooltip/focus regions', () => {
  const html = renderToStaticMarkup(React.createElement(SidebarResourceRow, {
    id: 'agent:one', href: '/agents/one', label: 'Open Boston in First Chat', title: 'Boston', detail: 'First Chat · #boston', icon: null,
    starred: false, onOpen() {}, onStar() {}, status: React.createElement(SidebarActivityBadge, { agent: { title: 'Boston', health: { status: 'needs_decision' } }, fresh: true }),
  }));
  assert.match(html, /href="\/agents\/one"/);
  assert.match(html, /aria-label="Open Boston in First Chat"/);
  assert.ok(html.indexOf('</a>') < html.indexOf('data-agent-status='), 'status must not nest inside the identity tooltip');
  assert.match(html, /aria-label="Boston · Needs your review" tabindex="0"/);
  assert.match(html, />Needs your review</);
});

test('activity time and current provider ownership are independent',()=>{
  const timestamp='2026-10-23T12:00:00.000Z';
  const run={status:'running',executionId:'run',runtimeOwnership:'running',providerSessionLive:true,
    leaseExpiresAt:'2099-01-01T00:00:00.000Z',runtimeActivity:{executionId:'run',lastActivityAt:timestamp}};
  const live={connectionStatus:'live',phaseEvidenceFresh:true};
  const active=agentStatusPresentation(run,live);
  assert.equal(active.label,'Working');assert.match(active.detail,/Provider connected/);
  assert.equal(active.lastProgress,'Last progress '+new Date(timestamp).toLocaleString());
  assert.equal(agentStatusPresentation(run,{connectionStatus:'reconnecting',phaseEvidenceFresh:false}).label,'Working');
  const confirmedAt='2026-10-24T15:00:00.000Z';
  const expired=agentStatusPresentation({...run,leaseExpiresAt:'2026-10-25T00:00:00Z'},{...live,confirmedAt,now:Date.parse('2026-10-25T00:00:00Z')});
  assert.equal(expired.status,'idle');
  assert.match(expired.label,/^Last seen working/);
  assert.ok(expired.detail.includes(new Date(confirmedAt).toLocaleString()));
  assert.equal(expired.lastProgress,active.lastProgress);
  for(const health of [{...run,providerSessionLive:false},{...run,runtimeActivity:{executionId:'different',lastActivityAt:timestamp}}]){
    const unverified=agentStatusPresentation(health,live);
    assert.equal(unverified.label,'Status unavailable');assert.equal(unverified.lastProgress,active.lastProgress);
    assert.doesNotMatch(unverified.detail,/Provider connected/);
  }
  const waiting=agentStatusPresentation({status:'waiting',reason:'awaiting_reports'},live);
  assert.equal(waiting.label,'Waiting for reports');
  const interrupted=agentStatusPresentation({status:'interrupted',lastMeaningfulActivityAt:timestamp},live);
  assert.equal(interrupted.label,'Interrupted');assert.equal(interrupted.lastProgress,active.lastProgress);
  assert.doesNotMatch(interrupted.detail,/Provider connected|Stalled/);
});

test('scoped Agent health prefers current terminal evidence to a late running read', async () => {
  const {agentDirectoryHealth,currentAgentDirectoryPage,currentAgentHealthProjection}=await import('../../apps/web/src/agentHealthEvidence.ts');
  const running={agentId:'same-agent',status:'running',executionId:'old'};
  const terminal={agentId:'same-agent',status:'failed'};
  const response=(id,generatedAt,health)=>({scope:{type:'project',id},generatedAt,agents:[health]});
  const older=response('A','2026-12-25T12:00:00.000Z',running);
  const newer=response('A','2026-12-25T12:00:02.000Z',terminal);
  assert.equal(currentAgentHealthProjection('A',newer,older),newer);
  const row={project:{id:'A'},agent:{id:'same-agent'},health:running,healthConfirmedAt:older.generatedAt};
  assert.deepEqual(agentDirectoryHealth(row,newer),{health:terminal,confirmedAt:newer.generatedAt});
  const other=response('B',newer.generatedAt,terminal);
  assert.equal(agentDirectoryHealth(row,other).health,running);
  assert.throws(()=>currentAgentHealthProjection('A',newer,other),/different project/);
  const settled={...row,health:terminal,healthConfirmedAt:newer.generatedAt};
  assert.equal(agentDirectoryHealth(settled,older).health,terminal);
  const page = item => ({kind:'agent',items:[{kind:'agent',...item}],starredItems:[]});
  const lateDirectory=currentAgentDirectoryPage([page(settled)],page(row));
  assert.equal(lateDirectory.items[0].health,terminal);
  const otherDirectory=currentAgentDirectoryPage([page(settled)],page({...row,project:{id:'B'}}));
  assert.equal(otherDirectory.items[0].health,running);
  const verified={...running,runtimeOwnership:'running',providerSessionLive:true,leaseExpiresAt:'2026-12-25T12:05:00.000Z'};
  const disconnected={...verified,providerSessionLive:false};
  const read=currentAgentHealthProjection('A',response('A',older.generatedAt,verified),response('A',newer.generatedAt,disconnected));
  const presentation=agentStatusPresentation(read.agents[0],{connectionStatus:'live',confirmedAt:newer.generatedAt});
  assert.match(presentation.label,/^Last seen working/);
  assert.ok(presentation.detail.includes(new Date(older.generatedAt).toLocaleString()));
});

test('waiting and stopping details name each current phase once and retain delivery evidence', () => {
  const since = '2026-12-25T12:00:00.000Z';
  const deliveryQueue = { ready: 0, timed: 1, nextAt: since, held: 2, attached: 0,
    holds: [{ reason: 'scheduler_hold', count: 2, since }] };
  const options = { connectionStatus: 'live', phaseEvidenceFresh: true };
  for (const [health, label, identity] of [
    [{ status: 'waiting', phase: { kind: 'waiting_on_request', requestId: 'request-current',
      dependencyCount: 1, additionalDependencyCount: 0, counterpartyAgentIds: ['agent-one'] } },
      'Waiting on Agent', /Agents agent-one; Request request-current; 1 unresolved request/],
    [{ status: 'waiting', phase: { kind: 'waiting_on_join', joinId: 'join-current', requestIds: ['request-one', 'request-two'],
      dependencyCount: 2, additionalDependencyCount: 0, counterpartyAgentIds: [] } },
      'Waiting on requests', /Join join-current; Requests request-one, request-two; 2 unresolved requests/],
    [{ status: 'running', executionId: 'execution-current', runtimeOwnership: 'cancelling',
      phase: { kind: 'stopping', executionId: 'execution-current', schedulerRunId: 'run-current' } },
      'Stopping', /Execution execution-current; Run run-current/],
  ]) {
    const presentation = agentStatusPresentation({ ...health, deliveryQueue, lastMeaningfulActivityAt: since }, options);
    assert.equal(presentation.label, label);
    assert.ok(presentation.detail.startsWith('Agent Status: ' + label), presentation.detail);
    assert.equal(presentation.detail.split('Agent Status:').length, 2, presentation.detail);
    assert.equal(presentation.detail.split(label).length, 2, presentation.detail);
    assert.match(presentation.detail, identity);
    assert.match(presentation.detail, /Last progress.*1 timed · next at .*2 held.*message delivery/);
    assert.ok(presentation.detail.includes(new Date(since).toLocaleString()));
  }
});
