import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { api } from '../../apps/web/src/api';
import { useWorkspaceStream, type WorkspaceConnectionState } from '../../apps/web/src/hooks/useWorkspaceStream';
import type { WorkspaceStreamHandlers } from '../../apps/web/src/api/types';
import { useAgentStream } from '../../apps/web/src/hooks/useAgentStream';
import { WorkspaceRefreshProvider, useReportWorkspaceRefresh } from '../../apps/web/src/components/WorkspaceRefreshContext';
import type { StreamHandlers } from '../../apps/web/src/api/types';
import { queryKeys } from '../../apps/web/src/queryKeys';
import { WorkspaceQueryError } from '../../apps/web/src/components/WorkspaceQueryError';
import { workspaceRead } from '../../apps/web/src/workspaceAvailability';
import { ApiRequestError } from '../../apps/web/src/api/types';
import { createPonderosaTheme } from '../../apps/web/src/theme';

function assert(value: unknown, message: string): asserts value { if (!value) throw Error(message); }
const settle = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); };
// Only this synthetic browser cell owns the clock. No live service or runtime.
function clock() {
  const originalSet = window.setTimeout, originalClear = window.clearTimeout, originalNow = Date.now;
  let now = originalNow(), serial = 0;
  const timers = new Map<number, { at: number; run(): void }>();
  window.setTimeout = ((run: () => void, delay = 0) => { const id = ++serial; timers.set(id, { at: now + Math.max(0, Number(delay)), run }); return id; }) as typeof setTimeout;
  window.clearTimeout = id => { timers.delete(id); };
  Date.now = () => now;
  return { async tick(ms: number) { const end = now + ms; for (let steps = 0; ; steps++) { assert(steps < 1000, 'bounded timer work'); await settle(); const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]; if (!next) break; now = Math.max(now, next[1].at); timers.delete(next[0]); next[1].run(); } now = end; await settle(); }, restore() { window.setTimeout = originalSet; window.clearTimeout = originalClear; Date.now = originalNow; } };
}

export async function workspaceFreshnessMountedRegression(): Promise<void> {
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host), client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  const savedSubscribe = api.subscribeWorkspace, savedAgentSubscribe = api.subscribeAgent, visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  const onlineDescriptor = Object.getOwnPropertyDescriptor(navigator, 'onLine');
  let online = true; Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
  const time = clock();
  let visibility = 'visible', handlers!: WorkspaceStreamHandlers, connection!: WorkspaceConnectionState;
  let agentHandlers!: StreamHandlers, agentSubscriptions = 0, agentClosed = 0;
  let subscriptions = 0, closed = 0, failA = false, holdA = false, resolveA: (() => void) | undefined;
  const calls = { a: 0, b: 0, unrelated: 0 };
  const messages: string[] = [];
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  api.subscribeWorkspace = (_cursor, next) => { subscriptions++; handlers = next; return { close() { closed++; } }; };
  api.subscribeAgent = (_id, _cursor, next) => { agentSubscriptions++; agentHandlers = next; return { close() { agentClosed++; } }; };
  function Fixture() {
    const agent = useAgentStream('synthetic-agent', 'a');
    useReportWorkspaceRefresh(agent.connectionStatus !== 'live' ? 'Test Agent live activity is reconnecting.' : undefined, () => agent.retry?.());
    const health = useQuery({ queryKey: queryKeys.agents.health('a'), initialData: [], queryFn: async () => { calls.a++; if (holdA) await new Promise<void>(resolve => { resolveA = resolve; }); if (failA) throw new ApiRequestError(502, 'status refresh failed'); return []; } });
    const history = useQuery({ queryKey: queryKeys.conversations.detail('quiet-chat'), initialData: [...messages], queryFn: async () => [...messages] });
    useQuery({ queryKey: queryKeys.agents.health('b'), initialData: [], queryFn: async () => { calls.b++; return []; } });
    useQuery({ queryKey: ['unrelated-active'], initialData: [], queryFn: async () => { calls.unrelated++; return new Promise<never>(() => {}); } });
    connection = useWorkspaceStream();
    return <><header><button>Views</button><button>Actions</button></header>
      <WorkspaceQueryError read={workspaceRead('a', 'Agent Statuses', health)}/>
      <section>{history.data?.map(message => <article key={message}>{message}</article>)}</section></>;
  }
  let instance = 'synthetic-ui004';
  const status = (cursor: number, extra = {}) => handlers.onStatus?.({ cursor, instanceId: instance, ...extra });
  let id = 0;
  const event = (projectId: string, replayed = false) => handlers.onEvent({ id: ++id, replayed, event: { type: 'coordination_changed', projectId, agentId: 'agent', conversationIds: [] }, at: '2026-11-09T00:00:00Z' } as never);
  const visible = async (value: string) => { visibility = value; document.dispatchEvent(new Event('visibilitychange')); await settle(); if (value === 'visible') { agentHandlers.onOpen?.(); agentHandlers.onStatus?.({ cursor: 0, instanceId: 'agent-ui004' }); await settle(); } };
  const quiet = () => !host.querySelector('[role="status"], [role="alert"], [aria-live], .MuiSnackbar-root') &&
    !/Reconnecting|Offline|Delayed|status refresh failed/i.test(host.textContent ?? '');
  const streamMessage = async (n: number, wait: number) => {
    messages.push(`Numbered message ${n}`);
    handlers.onEvent({ id: ++id, replayed:false, event:{type:'conversation_changed', projectId:'a', conversationId:'quiet-chat', action:'message'}, at:'2026-11-09T00:00:00.000Z' });
    await time.tick(wait);
    assert(quiet(), `Recovery remains quiet at milestone ${n}`);
    if (wait < 250) await time.tick(250);
    const rendered = [...host.querySelectorAll('article')].map(row => row.textContent);
    assert(rendered.join() === messages.join(), `Message ${n} renders in order during the independent read`);
  };
  try {
    localStorage.removeItem('ponderosa.workspace.cursor.v2'); localStorage.removeItem('ponderosa.workspace.instance.v1');
    flushSync(() => root.render(<ThemeProvider theme={createPonderosaTheme('light')}><QueryClientProvider client={client}><WorkspaceRefreshProvider><Fixture /></WorkspaceRefreshProvider></QueryClientProvider></ThemeProvider>));
    await settle(); agentHandlers.onOpen?.(); agentHandlers.onStatus?.({ cursor: 0, instanceId: 'agent-ui004' }); status(0); await time.tick(150);
    assert(connection.status === 'live' && connection.phaseEvidenceFresh, 'initial live requires canonical post-boundary reads');
    assert(calls.unrelated === 0, 'unrelated active query is outside phase proof');
    const beforeB = calls.b;
    holdA = true; event('a'); await time.tick(5_000); assert(resolveA, 'phase A read is in flight');
    for (let n = 0; n < 5; n++) { event('a'); event('b'); await time.tick(1_000); }
    assert(calls.b > beforeB, 'sustained events refresh B despite hung A');
    assert(!connection.phaseEvidenceFresh, 'in-flight boundary cannot manufacture fresh phase');
    holdA = false; resolveA!(); await time.tick(0);
    assert(!connection.phaseEvidenceFresh, 'older successful fetch never erases a newer same-query boundary');
    await time.tick(5_000);
    assert(connection.phaseEvidenceFresh, 'finite batches finish without global quiet');
    await visible('hidden'); handlers.onError?.(new Event('error')); await time.tick(90_000);
    assert(quiet(), 'hidden suspension never matures a visible warning');
    await visible('visible'); status(id + 2); await time.tick(150);
    assert(connection.status !== 'live', 'open status ahead of cursor is not recovery');
    event('a', true); event('b', true); await time.tick(650);
    assert(connection.status === 'live', 'verified replay and canonical refresh clear recovery promptly');
    assert(quiet(), 'successful resume has no warning flash');
    // Finite recovery may complete while newer events still need their next
    // bounded canonical read. Waiting for global silence would warn falsely.
    handlers.onError?.(new Event('error')); holdA = true; status(id); await time.tick(150);
    event('a'); await time.tick(1_000); event('a');
    holdA = false; resolveA!(); await time.tick(0);
    assert(connection.status === 'live' && !connection.phaseEvidenceFresh && quiet(), 'finite recovery completes while newer same-query work remains honestly stale');
    await time.tick(5_000); assert(connection.phaseEvidenceFresh, 'new boundary receives its own canonical read');
    agentHandlers.onError?.(new Event('error')); await time.tick(8_000);
    assert(quiet(), 'Agent-only recovery has no announcement or action');
    agentHandlers.onOpen?.(); agentHandlers.onStatus?.({ cursor: 0, instanceId: 'agent-ui004' }); await time.tick(0);
    assert(agentSubscriptions === 1 && subscriptions === 1 && quiet(), 'Owner catches up without a second hook subscription or manual action');
    const header = host.querySelector('header')!;
    const geometry = () => JSON.stringify([header, ...header.querySelectorAll('button')].map(node => node.getBoundingClientRect().toJSON()));
    const before = geometry();
    holdA = true; event('a'); await time.tick(5_000);
    for (const [index, elapsed] of [7900, 100, 21750].entries()) {
      await streamMessage(index + 1, elapsed);
      assert(quiet() && !connection.phaseEvidenceFresh && before === geometry(), 'Held status never delays messages or changes header');
    }
    holdA = false; resolveA!(); await time.tick(0);
    assert(quiet(), 'Completed status refresh remains quiet');
    const confirmed = connection.lastSuccessfulSyncAt;
    failA = true; event('a'); await time.tick(5_000); await time.tick(3_000);
    assert(quiet(), 'a three-second status failure stays quiet with a healthy stream');
    await time.tick(5_000);
    await streamMessage(4, 500);
    assert(quiet(), 'Failed status refresh is quiet while the next message paints');
    assert(connection.lastSuccessfulSyncAt === confirmed, 'failed resource never advances confirmed time');
    assert(connection.agentStatusesConfirmedAt === new Date(client.getQueryState(queryKeys.agents.health('a'))!.dataUpdatedAt).toISOString(),
      'the notice uses the last successful status snapshot for the affected query');
    failA = false; await time.tick(5_000); assert(quiet(), 'verified resource recovery clears warning');
    handlers.onError?.(new Event('error')); await time.tick(7_999); assert(quiet(), 'brief foreground reconnect stays quiet');
    await time.tick(1); assert(quiet(), 'Sustained foreground outage has no shell feedback');
    online = false; window.dispatchEvent(new Event('offline')); await time.tick(0);
    assert(quiet(), 'Offline has no shell feedback');
    online = true; window.dispatchEvent(new Event('online')); await time.tick(0);
    assert(connection.status !== 'live' && quiet(), 'Online alone does not certify recovery');
    status(id); await time.tick(150); assert(connection.status === 'live' && quiet(), 'recovery needs no reload');
    for (let n = 0; n < 3; n++) { await visible('hidden'); await time.tick(90_000); await visible('visible'); status(id); await time.tick(150); assert(quiet(), 'focus churn stays quiet'); }
    assert(subscriptions === 1, 'visibility does not create a second hook subscription');
    assert(calls.a < 20 && calls.b < 20, 'refresh requests stay bounded');
    status(0, { reset: true }); await time.tick(150); assert(connection.phaseEvidenceFresh, 'reset requires fresh canonical proof');
    holdA = true; event('a'); await time.tick(5_000);
    instance = 'synthetic-ui004-next'; status(0); await time.tick(50);
    holdA = false; resolveA!(); await time.tick(0);
    assert(connection.status !== 'live', 'old-server read cannot certify a new instance before replacement status');
    await time.tick(8_000); assert(quiet(), 'Replacement stream remains quiet after foreground grace');
    status(0); await time.tick(150); assert(connection.status === 'live' && quiet(), 'new-instance status and fresh reads recover');
    assert(subscriptions === 2, 'instance replacement creates exactly one replacement subscription');
    flushSync(() => root.unmount()); await time.tick(90_000); assert(agentClosed === 1, 'Unmount closes the single owned Agent source'); assert(closed === 2, 'instance replacement and unmount close each owned subscription exactly once');
    document.dispatchEvent(new Event('visibilitychange')); await time.tick(8_000); assert(subscriptions === 2, 'disposed lifecycle cannot reopen');
  } finally {
    if (host.childNodes.length) flushSync(() => root.unmount()); client.clear(); api.subscribeWorkspace = savedSubscribe; api.subscribeAgent = savedAgentSubscribe;
    visibilityDescriptor ? Object.defineProperty(document, 'visibilityState', visibilityDescriptor) : Reflect.deleteProperty(document, 'visibilityState');
    onlineDescriptor ? Object.defineProperty(navigator, 'onLine', onlineDescriptor) : Reflect.deleteProperty(navigator, 'onLine');
    time.restore(); host.remove();
  }
}

// UI037: freshness is per resource. A slow Agent Directory refresh and a tab resume on a
// healthy stream never make a confirmed Agent status read as reconnecting or unconfirmed.
export async function workspacePerResourceFreshnessRegression(): Promise<void> {
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host), client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  const savedSubscribe = api.subscribeWorkspace, visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  const time = clock(); let visibility = 'visible', handlers!: WorkspaceStreamHandlers, connection!: WorkspaceConnectionState, releaseDirectory: (() => void) | undefined;
  const statuses: string[] = [], waiting: Array<() => void> = []; let held = true;
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  api.subscribeWorkspace = (_cursor, next) => { handlers = next; return { close() {} }; };
  function Fixture() {
    useQuery({ queryKey: queryKeys.agents.health('a'), initialData: [], queryFn: async () => [] });
    useQuery({ queryKey: [...queryKeys.workspaceDirectory.kind('agent'), 'slow'], initialData: [], queryFn: () => held ? new Promise<never[]>(resolve => { waiting.push(() => resolve([])); releaseDirectory = () => { held = false; waiting.splice(0).forEach(run => run()); }; }) : Promise.resolve([]) });
    connection = useWorkspaceStream(); statuses.push(connection.status);
    return <header><button>Views</button></header>;
  }
  const notice = () => [...host.querySelectorAll('button')].find(button => /Reconnecting|Offline|Delayed/i.test(button.textContent ?? ''))?.textContent;
  const agentFresh = () => connection.phaseEvidenceFresh || (connection.stalePhaseResources !== undefined && !connection.stalePhaseResources.includes('Agent Statuses'));
  try {
    localStorage.removeItem('ponderosa.workspace.cursor.v2'); localStorage.removeItem('ponderosa.workspace.instance.v1');
    flushSync(() => root.render(<ThemeProvider theme={createPonderosaTheme('light')}><QueryClientProvider client={client}><WorkspaceRefreshProvider><Fixture /></WorkspaceRefreshProvider></QueryClientProvider></ThemeProvider>));
    await settle(); handlers.onStatus?.({ cursor: 0, instanceId: 'ui037' }); await time.tick(150);
    assert(releaseDirectory, 'directory refresh is held in flight');
    assert(connection.status === 'live', 'a caught-up stream is live while a slow directory still refreshes');
    assert(connection.stalePhaseResources?.join() === 'Agent Directory' && agentFresh(), 'only the slow resource is unconfirmed; Agent statuses stay fresh');
    await time.tick(8_000);
    assert(connection.status === 'live' && !/Reconnecting|Offline/.test(notice() ?? ''), 'a slow resource never becomes a global reconnect or outage');
    assert(!notice(), 'Slow directory remains quiet after the previous grace period');
    statuses.length = 0; visibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); await settle();
    visibility = 'visible'; document.dispatchEvent(new Event('visibilitychange')); await time.tick(150);
    assert(!statuses.some(status => status !== 'live'), 'tab resume on a connected stream never flashes Reconnecting: ' + statuses.join());
    releaseDirectory!(); await time.tick(5_000);
    assert(connection.phaseEvidenceFresh && !connection.stalePhaseResources?.length && !notice(), 'the indicator clears once the resource recovers');
  } finally {
    root.unmount(); client.clear(); api.subscribeWorkspace = savedSubscribe;
    visibilityDescriptor ? Object.defineProperty(document, 'visibilityState', visibilityDescriptor) : Reflect.deleteProperty(document, 'visibilityState');
    time.restore(); host.remove();
  }
}
