import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const sha = value => createHash('sha256').update(value).digest('hex');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const load = (source, file) => import(pathToFileURL(path.join(path.resolve(source), 'server', file)));

export async function verifyJobRadarBridge(source, {
  root, request, projectId, actor, postingUrl, value, artifactId, artifactSha256, actions, setDrop, restartEngine, native, openPosting, rawPostCount,
}) {
  const [{openDomain}, {nativeApplication}, {privateHttp}, {createTrustedTrackerSync}] = await Promise.all(
    ['domain.mjs', 'native-application.mjs', 'http.mjs', 'tracker-sync.mjs'].map(file => load(source, file)),
  );
  for (const lost of [false, true]) {
    if (native) await openPosting();
    setDrop(lost);
    const directory = path.join(root, lost ? 'radar-lost' : 'radar-accepted');
    await mkdir(directory);
    const dbPath = path.join(directory, 'radar.sqlite3');
    let domain;
    let entry;
    let issued;
    let evidence;
    let record;
    const calls = [];
    const count = actions.length;
    const id = 'synthetic-job';
    const postingId = '2d9fa518-f0fd-430a-8d0a-a54d04cb1770';
    // The Ashby-shaped identity is a Radar domain fixture. Only the loopback URL is used for transport.
    const listingUrl = 'https://jobs.ashbyhq.com/example/' + postingId;
    const owner = {branchId: 'fixture', projectId, chatId: actor.conversationId, agentId: actor.agentId};
    const document = {id: 'resume', name: 'Synthetic.pdf', mimeType: 'application/pdf', artifactId, sha256: artifactSha256};
    const decision = {status: 'pending', options: [{id: 'approve', label: 'Approve'}]};
    const server = privateHttp({port: 0, password: 'disposable-radar-password', callback: (req, res, url) =>
      entry.callback({req, res, url, domain})});
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const options = {
        secret: 'disposable-browser-connection-secret', stateDirectory: directory, port: server.address().port,
        branches: {
          async readArtifact(actual, artifact) {
            assert.deepEqual(actual, owner);
            assert.equal(artifact.sha256, artifactSha256);
            return {sha256: artifactSha256};
          },
          async readDecision(actual, decisionId) {
            assert.deepEqual(actual, owner);
            assert.equal(decisionId, 'fixture-decision');
            return decision;
          },
          async respondDecision(actual, decisionId, optionId) {
            assert.deepEqual(actual, owner);
            assert.equal(decisionId, 'fixture-decision');
            Object.assign(decision, {status: 'resolved', response: {optionId}});
          },
        },
        browserSubmission: {
          supports: job => job.listingUrl === listingUrl,
          async prepare({job, artifact}) {
            assert.deepEqual(job.owner, owner);
            await artifact(job.packet.documents[0]);
            const binding = await request({kind: 'bind'});
            assert.match(binding.id, uuid);
            assert.match(binding.pageId, uuid);
            return binding;
          },
          async dispatch({job, prepared: binding, attempt}) {
            assert.equal(domain.getJob(id).attempt.id, attempt.id);
            assert.equal(attempt.packetHash, job.packetHash);
            assert.match(attempt.id, /^[a-f0-9]{64}$/u);
            const attemptId = attempt.id;
            const fields = Object.fromEntries(job.packet.fields.map(field => [field.id, field.value]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
            const doc = job.packet.documents[0];
            const revision = job.revision;
            const canonical = {attemptId, projectId, ...actor, bindingId: binding.id, pageId: binding.pageId,
              postingId: 'a', postingUrl, destination: postingUrl + '/submit', ...(native ? {transport: 'native'} : {}),
              revision, fields,
              artifactId: doc.artifactId, artifactSha256: doc.sha256};
            issued = {kind: 'submit', binding, attemptId, revision, fields, artifactId: doc.artifactId,
              artifactSha256: doc.sha256, packetSha256: sha(JSON.stringify(canonical))};
            const reply = await request(issued);
            if (reply.status !== 'observed') return {outcome: 'uncertain', evidence: {reason: 'Fixture result unverified'}};
            assert.equal(reply.attemptId, issued.attemptId);
            assert.equal(reply.packetSha256, issued.packetSha256);
            assert.equal(reply.postingId, 'a');
            assert.match(reply.evidenceId, uuid);
            assert.match(reply.fixtureReceiptId, uuid);
            assert.notEqual(reply.evidenceId, reply.fixtureReceiptId);
            evidence = reply;
            // This receipt is accepted only by this synthetic test and its inert Tracker.
            return {outcome: 'accepted', evidence: {receiptId: reply.fixtureReceiptId, acceptedAt: '2026-12-02T16:00:00Z'}};
          },
        },
        syncVerified: createTrustedTrackerSync({origin: 'https://tracker.example', token: 'disposable-test-token',
          async fetcher(url, init) {
            assert.equal(url.href, 'https://tracker.example/mcp');
            assert.equal(domain.verifiedNativeReceiptForSync(id).receipt.receiptId, evidence.fixtureReceiptId);
            const {id: requestId, method, params} = JSON.parse(init.body);
            const reply = result => Response.json({id: requestId, result});
            if (method === 'initialize') return reply({protocolVersion: '2025-11-25', serverInfo: {name: 'job-tracker-mcp'}});
            calls.push(params.name);
            if (params.name === 'search_applications') return reply({structuredContent: {applications: [], meta: {has_more: false}}});
            if (params.name === 'create_application') {
              assert.equal(record, undefined);
              record = {...params.arguments, id: 'inert-record'};
            } else assert.equal(params.name, 'get_application');
            return reply({structuredContent: {application: record}});
          },
        }),
      };
      const reopen = () => {
        domain?.close();
        domain = openDomain(dbPath, {mode: 'standalone'});
        domain.recoverInterrupted();
        entry = nativeApplication(options);
      };
      reopen();
      domain.admit('fixture', [{id, title: 'Synthetic Engineer', company: 'Synthetic Lab', listingUrl, duplicateStatus: 'clear', score: 90}]);
      domain.setOwner(id, owner);
      const assignment = entry.assignment({job: domain.getJob(id), owner});
      const {endpoint, bearer} = JSON.parse(await readFile(assignment.connectionFile, 'utf8'));
      const send = async (action, input) => {
        const response = await fetch(endpoint + '/' + action, {
          method: 'POST', redirect: 'error', headers: {authorization: 'Bearer ' + bearer, 'content-type': 'application/json'},
          body: JSON.stringify(input),
        });
        await response.arrayBuffer();
        return response.status;
      };
      assert.equal(await send('packet', {revision: 0, destination: listingUrl + '/application', decisionId: 'fixture-decision',
        packet: {fields: [{id: 'answer', prompt: 'Synthetic answer', value}], documents: [document], questionnaire: null,
          formReview: {state: 'inspected', applicationUrl: listingUrl + '/application',
            uploads: [{label: 'Synthetic attachment', required: true, documentId: document.id}], gaps: []}}}), 200);
      assert.equal(await send('submit', {revision: 1}), 503);
      assert.equal(actions.length, count);
      await entry.approve(domain, domain.getJob(id), {revision: 1});
      assert.equal(await send('submit', {revision: 1}), 200);
      assert.equal(actions.length, count + 1);
      assert.ok(issued);
      assert.deepEqual(actions.at(-1).fields, {answer: value});
      assert.equal(sha(Buffer.from(actions.at(-1).artifact.base64, 'base64')), artifactSha256);
      assert.equal(actions.at(-1).attemptId, issued.attemptId);
      assert.equal(domain.getJob(id).status, lost ? 'uncertain' : 'submitted');
      const postsAfterDispatch = rawPostCount();
      if (lost) {
        assert.equal(domain.getJob(id).receipt, undefined);
        await restartEngine();
        reopen();
        assert.equal(await send('submit', {revision: 1}), 200);
        assert.equal(domain.getJob(id).status, 'uncertain');
        assert.deepEqual(await request(issued), {status: 'uncertain'});
        assert.deepEqual(calls, []);
      } else {
        assert.equal(domain.getJob(id).receipt.receiptId, actions.at(-1).receipt);
        assert.deepEqual(calls, ['search_applications', 'create_application', 'get_application']);
        assert.deepEqual(record, {companyName: 'Synthetic Lab', roleTitle: 'Synthetic Engineer',
          careersPageUrl: listingUrl, requisitionId: postingId, genericStatus: 'applied',
          appliedAt: '2026-12-02T16:00:00.000Z', id: 'inert-record'});
        assert.equal(await send('submit', {revision: 1}), 200);
        assert.equal(calls.length, 3);
      }
      assert.equal(actions.length, count + 1);
      assert.equal(rawPostCount(), postsAfterDispatch);
    } finally {
      domain?.close();
      await new Promise(resolve => server.close(resolve));
    }
  }
}
