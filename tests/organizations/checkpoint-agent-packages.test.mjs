import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,appendFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {checkpointPackageCustody} from '../../apps/server/dist/checkpoint-agent-packages.js';
import Database from 'better-sqlite3';
import {beginSourceCapture,commitSourceCapture,releaseSourceCapture} from '../../packages/agents/dist/source-capture-boundary.js';

const source={checkpointId:'checkpoint-1',sourceChatId:'chat',agentIds:['agent'],intent:{executionId:'execution',resourceStepId:'step',resourceGeneration:1,frontierSha256:'a'.repeat(64),bindingSha256:'b'.repeat(64),configurationSha256:'c'.repeat(64)}};
const portable=()=>({schema:'ponderosa.agent-package.v1',mode:'full',kind:'agent',exportedAt:'2026-11-01T00:00:00.000Z',sourceLabel:'Chat',rootRef:'agent',agents:[{ref:'agent',title:'Agent',engine:'codex',sourceChat:{ref:'chat',title:'Chat'},managementPermissions:{allowAutomaticDescendantDeletion:false,allowAutomaticDescendantReorganization:false},history:[{role:'user',text:'retained original'}],artifacts:[]}]});
const fixture=async work=>{const directory=await mkdtemp(path.join(tmpdir(),'checkpoint-package-'));try{await work(directory);}finally{await rm(directory,{recursive:true,force:true});}};

test('retained package survives new service instance without source lookup and release stays released',()=>fixture(async directory=>{
  const receipt=await checkpointPackageCustody(directory).capture(source,'cut-1',async()=>portable());
  const restarted=checkpointPackageCustody(directory);
  assert.deepEqual(await restarted.inspect(source),{state:'retained',receipt});
  await assert.rejects(restarted.inspect({...source,intent:{...source.intent,resourceGeneration:2}}),/intent conflict/);
  assert.equal((await restarted.read(receipt)).agents[0].history[0].text,'retained original');
  assert.deepEqual(await restarted.capture(source,'later-cut',async()=>{throw Error('source deleted');}),receipt);
  await restarted.release(receipt);
  await checkpointPackageCustody(directory).release(receipt);
  await assert.rejects(restarted.read(receipt),/released/);
  await assert.rejects(restarted.capture(source,'later-cut',async()=>portable()),/released/);
}));
test('interrupted capture never silently recaptures a later cut',()=>fixture(async directory=>{
  const custody=checkpointPackageCustody(directory);
  await assert.rejects(custody.capture(source,'cut-1',async()=>{throw Error('interruption');}),/interruption/);
  let called=false;
  await assert.rejects(checkpointPackageCustody(directory).capture(source,'cut-2',async()=>{called=true;return portable();}),/interrupted/);
  assert.equal(called,false);
  assert.equal((await custody.inspect(source)).state,'failed');
}));
test('digest length and source membership are required before retained import',()=>fixture(async directory=>{
  const custody=checkpointPackageCustody(directory),receipt=await custody.capture(source,'cut-1',async()=>portable());
  await assert.rejects(custody.read({...receipt,agentIds:['other']}),/receipt/);
  const key=createHash('sha256').update(source.checkpointId).digest('hex');
  await appendFile(path.join(directory,'checkpoint-package-custody',`${key}.payload`),' ');
  await assert.rejects(custody.read(receipt),/bytes unavailable or changed/);
}));
test('a source write during export cannot publish a retained custody receipt',()=>fixture(async directory=>{
  const db=new Database(':memory:'),custody=checkpointPackageCustody(directory);db.exec('CREATE TABLE source(value TEXT)');
  const token=beginSourceCapture(db);
  try{
    await assert.rejects(custody.capture(source,token.boundaryId,async()=>{db.exec("INSERT INTO source VALUES('changed')");return portable();},publish=>commitSourceCapture(token,publish)),/source changed/);
    const state=await custody.inspect(source);assert.equal(state.state,'failed');assert.equal(state.reason,'source_changed');
  }finally{releaseSourceCapture(token);db.close();}
}));

test('issued host digest participates in custody identity and synchronous seal receives exact receipt',()=>fixture(async directory=>{
 const db=new Database(':memory:');db.exec('CREATE TABLE seals(value TEXT)');
 const issued={...source,intent:{...source.intent,hostCutSha256:'d'.repeat(64)}},custody=checkpointPackageCustody(directory),token=beginSourceCapture(db);let sealed;
 try{
  const receipt=await custody.capture(issued,token.boundaryId,async()=>portable(),(publish,receipt)=>commitSourceCapture(token,()=>{sealed=receipt;db.prepare('INSERT INTO seals VALUES(?)').run(receipt.sha256);publish();}));
  assert.deepEqual(sealed,receipt);assert.equal(db.prepare('SELECT value FROM seals').get().value,receipt.sha256);
  await assert.rejects(custody.inspect({...issued,intent:{...issued.intent,hostCutSha256:'e'.repeat(64)}}),/conflict/);
 }finally{releaseSourceCapture(token);db.close();}
}));
test('failed issued seal publishes neither Branch SQL nor a custody receipt',()=>fixture(async directory=>{
 const db=new Database(':memory:');db.exec('CREATE TABLE seals(value TEXT)');const custody=checkpointPackageCustody(directory),token=beginSourceCapture(db);
 try{
  await assert.rejects(custody.capture(source,token.boundaryId,async()=>portable(),(publish,receipt)=>commitSourceCapture(token,()=>{db.prepare('INSERT INTO seals VALUES(?)').run(receipt.sha256);throw Error('Branch seal refused');})),/Branch seal refused/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM seals').get().n,0);assert.equal((await custody.inspect(source)).state,'failed');
 }finally{releaseSourceCapture(token);db.close();}
}));

test('synchronous admission custody verification binds current retained bytes and rejects release or substitution',()=>fixture(async directory=>{
 const custody=checkpointPackageCustody(directory),receipt=await custody.capture(source,'sync-admission-cut',async()=>portable());
 assert.equal(custody.verifyNow(receipt),receipt.sha256);
 assert.throws(()=>custody.verifyNow({...receipt,intent:{...receipt.intent,hostCutSha256:'a'.repeat(64)}}),/custody/);
 await custody.release(receipt);assert.throws(()=>custody.verifyNow(receipt));
}));

test('expert restart distinguishes an interrupted attempt from a published exact receipt',()=>fixture(async directory=>{
  const state=path.join(directory,'owner.sqlite'),db=new Database(state),competing=new Database(state);
  db.exec("CREATE TABLE attempt(id TEXT); INSERT INTO attempt VALUES ('checkpoint-1')");
  const custody=checkpointPackageCustody(directory);
  let entered, release;
  const staging=new Promise(resolve=>{entered=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  const capture=custody.capture(source,'old-cut',async()=>{
    entered();
    await gate;
    return portable();
  },(publish)=>db.transaction(()=>{
    assert.equal(db.prepare('SELECT id FROM attempt').get().id,source.checkpointId,'obsolete attempt cannot seal');
    publish();
  }).immediate());
  const outcome=assert.rejects(capture,/obsolete attempt cannot seal/);
  try{
    await staging;
    const reopened=checkpointPackageCustody(directory);
    assert.equal((await reopened.inspect(source)).state,'capturing');
    const next={...source,checkpointId:'fresh-attempt'};
    competing.transaction(()=>reopened.reconcileExpertFinal(source,'capturing',(...authority)=>{
      assert.deepEqual(authority,[]);
      competing.prepare('UPDATE attempt SET id=?').run(next.checkpointId);
    })).immediate();
    release();
    await outcome;
    const published=await reopened.capture(next,'fresh-cut',async()=>portable());
    db.transaction(()=>reopened.reconcileExpertFinal(next,'retained',(...authority)=>{
      assert.deepEqual(authority,[],'a valid payload and receipt give no sealing authority');
      db.prepare('UPDATE attempt SET id=?').run('next-authorized-attempt');
    })).immediate();
    assert.equal(reopened.verifyNow(published),published.sha256,'retain the unadopted published evidence');
    assert.throws(()=>db.transaction(()=>reopened.reconcileExpertFinal(next,'capturing',()=>assert.fail())).immediate(),/interruption evidence changed/);
    const payload=path.join(directory,'checkpoint-package-custody',published.custodyId+'.payload');
    await appendFile(payload,'tampered');
    assert.throws(()=>db.transaction(()=>reopened.reconcileExpertFinal(next,'retained',()=>assert.fail())).immediate(),/custody bytes/);
  }finally{release();await outcome;competing.close();db.close();}
}));
