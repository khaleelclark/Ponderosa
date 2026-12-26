import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { api } from '../../apps/web/src/api';
import type { WorkspaceStreamHandlers } from '../../apps/web/src/api/types';
import { useWorkspaceStream } from '../../apps/web/src/hooks/useWorkspaceStream';
import { queryKeys } from '../../apps/web/src/queryKeys';

function assert(value: unknown, message: string): asserts value { if (!value) throw Error(message); }

async function until(check: () => boolean, message: string) {
  const deadline = performance.now() + 3_000;
  while (!check() && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 16));
  assert(check(), message);
}

export async function quietReconnectReadBoundaryRegression() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const rootElement = document.createElement('div');
  document.body.append(rootElement);
  const root = createRoot(rootElement);
  const key = queryKeys.conversations.detail('fixture-chat');
  const receiptKey = queryKeys.conversations.activeDeliveryReceipts('fixture-chat', 'operation-1', '');
  const transport = api.subscribeWorkspace;
  const visibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  const owners: Array<{ from?: number; callbacks: WorkspaceStreamHandlers; closed: boolean }> = [];
  let transcript = ['m1'], receipt = 'unknown', hold = false, aborted = false, reads = 0, receiptReads = 0;
  let releaseOld: (() => void) | undefined;
  const invokeVisibility = (value: string) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  api.subscribeWorkspace = (from, callbacks) => {
    const owner = { from, callbacks, closed: false };
    owners.push(owner);
    return { close: () => { assert(!owner.closed, 'each transport is disposed once'); owner.closed = true; } };
  };
  function Fixture() {
    const connection = useWorkspaceStream();
    const messages = useQuery({
      queryKey: key,
      initialData: ['m1'],
      queryFn: ({ signal }) => {
        reads++;
        if (!hold) return Promise.resolve(transcript);
        signal.addEventListener('abort', () => { aborted = true; }, { once: true });
        return new Promise<string[]>(resolve => { releaseOld = () => resolve(['expired']); });
      },
    });
    const delivery = useQuery({
      queryKey: receiptKey,
      initialData: 'unknown',
      queryFn: async () => { receiptReads++; return receipt; },
    });
    return <><output>{connection.status}:{messages.data.join(',')}:{delivery.data}</output><input defaultValue="retained draft" /></>;
  }
  try {
    localStorage.removeItem('ponderosa.workspace.cursor.v2');
    localStorage.removeItem('ponderosa.workspace.instance.v1');
    invokeVisibility('visible');
    flushSync(() => root.render(<QueryClientProvider client={client}><Fixture /></QueryClientProvider>));
    await until(() => owners.length === 1, 'one subscribed workspace owner');
    const first = owners[0].callbacks;
    first.onStatus!({ cursor: 1, instanceId: 'fixture-instance' });
    first.onCursor!(1);
    await until(() => rootElement.textContent === 'live:m1:unknown', 'initial canonical projection');
    const editor = rootElement.querySelector('input')!;
    editor.focus();
    hold = true;
    void client.refetchQueries({ queryKey: key });
    await until(() => Boolean(releaseOld), 'pre-suspension transcript GET is held');
    invokeVisibility('hidden');
    first.onError!(Error('offline'));
    assert(aborted, 'disconnect aborts the stale read without removing cached messages');
    hold = false;
    transcript = ['m1', 'm2']; receipt = 'accepted';
    invokeVisibility('visible');
    invokeVisibility('visible');
    first.onStatus!({ cursor: 4, instanceId: 'fixture-instance' });
    assert(receiptReads === 0, 'receipt is unchanged before replay is caught up');
    first.onCursor!(4);
    await until(() => rootElement.textContent === 'live:m1,m2:accepted', 'replay schedules transcript and exact receipt readback');
    releaseOld!();
    await new Promise(resolve => requestAnimationFrame(resolve));
    assert((client.getQueryData<string[]>(key) ?? []).join(',') === 'm1,m2', 'late old read cannot replace accepted snapshot');
    assert(editor === rootElement.querySelector('input') && document.activeElement === editor && editor.value === 'retained draft', 'editor and unsent draft stay in place');

    first.onStatus!({ cursor: 2, instanceId: 'replacement-instance', reset: true, snapshot: true });
    first.onCursor!(900);
    await until(() => owners.length === 2, 'one fresh transport for a different server instance');
    assert(owners[0].closed && owners[1].from === 0, 'retired stream cannot advance replacement cursor');
    transcript = ['m1', 'm2', 'm3'];
    owners[1].callbacks.onStatus!({ cursor: 2, instanceId: 'replacement-instance', reset: true, snapshot: true });
    await until(() => rootElement.textContent === 'live:m1,m2,m3:accepted', 'replacement snapshot reconciles without duplicating messages or losing receipt');
    assert(reads === 3 && receiptReads === 2, 'one canonical read per recovery');
    assert(client.getMutationCache().getAll().length === 0, 'recovery owns no mutations');
  } finally {
    flushSync(() => root.unmount());
    client.clear();
    api.subscribeWorkspace = transport;
    if (visibility) Object.defineProperty(document, 'visibilityState', visibility);
    else Reflect.deleteProperty(document, 'visibilityState');
    rootElement.remove();
  }
  assert(owners.length === 2 && owners.every(owner => owner.closed), 'all transport owners close on navigation');
}
