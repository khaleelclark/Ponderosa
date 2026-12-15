import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BrowserSessionManager } from '../../apps/server/dist/browser-session-manager.js';

for (const startedInput of [false, true]) {
  test(`preflight fences queued input and reports earlier in-flight input (${startedInput})`, { timeout: 10_000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'browser-preflight-'));
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const page = { pageId: 'page', title: 'Fixture', url: 'about:blank' };
    const calls = [];
    let alive = true;
    const manager = new BrowserSessionManager(dir, async () => ({
      isAlive: () => alive,
      pages: async () => ({ activePageId: page.pageId, pages: [{ ...page, active: true, isNew: false, closable: false }] }),
      pageInfo: async () => page,
      cancelPendingFileChooser: async () => {},
      close: async () => { alive = false; },
      inspect: async () => {
        entered.resolve();
        await release.promise;
        return '{}';
      },
      click: async selector => {
        calls.push(selector);
        entered.resolve();
        await release.promise;
        return page;
      },
    }), () => {});
    t.after(async () => {
      release.resolve();
      await manager.closeAll('fixture_shutdown');
      await rm(dir, { recursive: true, force: true });
    });
    const scope = { agentId: 'browser', runId: 'browser', conversationId: 'chat', projectId: 'project',
      owner: { version: 1, kind: 'chat', conversationId: 'chat' }, actorAgentId: 'agent', actorRunId: 'run' };
    const open = await manager.open(scope, undefined, 'operator');
    const grant = await manager.setControl(scope, 'agent', open.controlEpoch);
    const binding = { sessionId: grant.id, pageId: page.pageId, agentId: 'agent', runId: 'run' };
    await assert.rejects(manager.setControl(scope, 'operator', grant.controlEpoch, { ...binding, runId: 'other' }), { statusCode: 409 });

    const earlier = startedInput ? manager.act(scope, { action: 'click', selector: '#earlier' }) : manager.inspect(scope);
    await entered.promise;
    let returned = false;
    const fence = manager.setControl(scope, 'operator', grant.controlEpoch, binding).then(value => {
      returned = true;
      return value;
    });
    const takeover = assert.rejects(manager.setControl(scope, 'agent'), { statusCode: 409 });
    const afterFence = assert.rejects(manager.act(scope, { action: 'click', selector: '#late' }), { statusCode: 409 });
    await Promise.resolve();
    assert.equal(returned, false);
    release.resolve();

    await earlier;
    const handoff = await fence;
    await Promise.all([takeover, afterFence]);
    assert.equal(manager.get(scope.agentId).controlOwner, 'operator');
    assert.equal(handoff.preflightNonDispatch, !startedInput);
    assert.equal(handoff.controlOwner, 'operator');
    assert.equal(handoff.controlEpoch, grant.controlEpoch + 1);
    assert.deepEqual(calls, startedInput ? ['#earlier'] : []);
    await assert.rejects(manager.setControl(scope, 'operator', grant.controlEpoch, binding), { statusCode: 409 });
  });
}
