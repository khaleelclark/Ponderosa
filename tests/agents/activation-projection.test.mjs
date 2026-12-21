import assert from 'node:assert/strict';
import test from 'node:test';
import { providerActivation } from '../../packages/agents/dist/coordination-v3-provider-failure-projection.js';
import { initProjectionState, projectEvent } from '../../packages/agents/dist/projectors.js';

const sqlite = { prepare(sql) {
  assert.match(sql, /SELECT request_update/);
  return { all: () => [] };
} };
const activation = {
  id: 'activation', kind: 'message', priority: 70,
  dispatch_policy: 'steer_or_run', prompt_class: 'human',
  payload_json: JSON.stringify({ text: 'retained canonical input' }),
  delivery_failures: 2, last_delivery_error: null, provider_failure_category: null,
};

test('fresh Runs and steering preserve the complete provider activation contract', () => {
  assert.deepEqual(providerActivation(sqlite, activation), {
    id: 'activation', kind: 'message', priority: 70,
    dispatchPolicy: 'steer_or_run', promptClass: 'human',
    payload: { text: 'retained canonical input' }, deliveryFailures: 2,
  });
  assert.deepEqual(providerActivation(sqlite, { ...activation, last_delivery_error: 'Exact delivery cause' }), {
    ...providerActivation(sqlite, activation), lastDeliveryError: 'Exact delivery cause',
  });
});

test('shared activation projection retains provider failure sanitization and malformed-payload disclosure', () => {
  const projected = providerActivation(sqlite, {
    ...activation, last_delivery_error: 'private raw provider failure', provider_failure_category: 'rate_limit',
  });
  assert.ok(projected.lastDeliveryError);
  assert.notEqual(projected.lastDeliveryError, 'private raw provider failure');
  assert.deepEqual(providerActivation(sqlite, { ...activation, payload_json: '{' }).payload, {
    activationId: 'activation', detail: 'Activation payload is unavailable.',
  });
});

test('queued messages cannot change Run attribution and a watch Run has no user source', () => {
  let state=initProjectionState('codex'), seq=0;
  const project=event=>{
    const result=projectEvent('fixture',state,{seq:++seq,ts:'2026-12-15T12:00:00.000Z',event});
    state=result.state;
    return result.ops.find(op=>op.kind==='insert_run')?.row;
  };
  const message=eventId=>project({type:'communication_projection',role:'user',communicationEventId:eventId,text:'Repeated text'});
  const start=(executionId,sourceCommunication)=>project({type:'agent_lifecycle',status:'running',
    reason:'active_run',executionId,sourceCommunication});
  message('A');
  const first=start('first',{eventId:'A',text:'Repeated text'});
  message('B');
  message('C');
  const second=start('second',{eventId:'B',text:'Repeated text'});
  const third=start('third',{eventId:'C',text:'Repeated text'});
  message('D');
  const watch=start('watch',null);
  assert.deepEqual([first,second,third,watch].map(run=>[run.communicationEventId,run.title]),
    [['A','Repeated text'],['B','Repeated text'],['C','Repeated text'],[null,'Run']]);
});
