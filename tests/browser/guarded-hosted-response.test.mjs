import assert from 'node:assert/strict';
import test from 'node:test';
import { armHostedResponse, parseHostedResponse } from '../../apps/server/dist/guarded-hosted-response.js';

const url = 'https://fixture.invalid/graphql';
const documentUrl = 'https://fixture.invalid/application';
const context = { sessionId: 'tab-one', frameId: 'top', loaderId: 'document', contextId: 1,
  documentUrl, attemptId: 'attempt', packetSha256: 'packet', pageId: 'page' };
const policy = parseHostedResponse({ url, method: 'POST', requestEquals: { operationName: 'Submit' },
  requestPaths: ['operationName'], responsePaths: ['data.result'] }, documentUrl);

for (const mode of ['different tab', 'different frame', 'different loader', 'stale authority', 'container result']) {
  test(`hosted response observer omits ${mode} and releases CDP resources`, async () => {
    const listeners = new Set(), closeListeners = new Set(), commands = [];
    let stale = false;
    const connection = {
      onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      onClose(fn) { closeListeners.add(fn); return () => closeListeners.delete(fn); },
      async send(method) {
        commands.push(method);
        return method === 'Network.getResponseBody' ? { body: JSON.stringify({ data: { result: {} } }), base64Encoded: false } : {};
      },
    };
    const observer = await armHostedResponse(connection, policy, context, Date.now() + 650, () => {
      if (stale) throw new Error('Lost live authority');
    });
    assert.ok(observer);
    const clickAt = Date.now();
    const send = (method, params) => {
      for (const fn of listeners) fn({ method, sessionId: mode === 'different tab' ? 'tab-two' : context.sessionId,
        params: { requestId: 'cdp-request', documentURL: documentUrl,
          frameId: mode === 'different frame' ? 'iframe' : context.frameId,
          loaderId: mode === 'different loader' ? 'replacement' : context.loaderId, ...params } });
    };
    const headers = { 'content-type': 'application/json' };
    send('Network.requestWillBeSent', { wallTime: (clickAt + 1) / 1000,
      request: { url, method: 'POST', headers, postData: '{"operationName":"Submit"}' } });
    send('Network.responseReceived', { response: { url, status: 200, headers } });
    send('Network.loadingFinished', { encodedDataLength: 32 });
    if (mode === 'stale authority') stale = true;
    assert.equal(await observer.finish(clickAt), undefined);
    assert.equal(listeners.size, 0);
    assert.equal(closeListeners.size, 0);
    assert.deepEqual(commands, ['Network.enable', ...(mode === 'container result' ? ['Network.getResponseBody'] : []), 'Network.disable']);
  });
}
