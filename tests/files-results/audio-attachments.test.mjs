import test from 'node:test';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { prepareAssetUpload } from '../../apps/server/dist/assets.js';
import { withFixture, fixtureTestOptions as options } from '../shared/fixture.mjs';

const box=(type,bytes)=>{const header=Buffer.alloc(8);header.writeUInt32BE(bytes.length+8);header.write(type,4);return Buffer.concat([header,bytes]);};
const opus=Buffer.concat([Buffer.from('OggS'),Buffer.alloc(22),Buffer.from([1,19]),Buffer.from('OpusHead'),Buffer.alloc(11)]);
const webm=readFileSync(new URL('../fixtures/native-opus-voice.webm',import.meta.url));
const handler=Buffer.alloc(24);handler.write('soun',8);
const mp4=Buffer.concat([box('ftyp',Buffer.from('M4A     ')),box('moov',Buffer.concat([box('trak',box('mdia',box('hdlr',handler))),box('stsd',Buffer.from('mp4a'))])),box('mdat',Buffer.from([1]))]);
for(const [mediaType,name,body] of [['audio/ogg','recording.ogg',opus],['audio/webm','recording.webm',webm],['audio/mp4','recording.m4a',mp4]]) {
 test(`recorded ${mediaType} retains canonical playback type`,async()=>{
  const asset=await prepareAssetUpload({body,name,declaredType:`${mediaType};codecs=opus`});
  assert.equal(asset.mediaType,mediaType);
  await assert.rejects(prepareAssetUpload({body,name:'wrong.png',declaredType:mediaType}));
  await assert.rejects(prepareAssetUpload({body:Buffer.from('not audio'),name,declaredType:mediaType}));
  await assert.rejects(prepareAssetUpload({body,name,declaredType:'image/png'}));
 });
}

test('audio container aliases require matching verified bytes and extension', async () => {
 const aliases = [
  ['video/webm', 'audio/webm', 'recording.webm', webm],
  ['application/ogg', 'audio/ogg', 'recording.ogg', opus],
  ['audio/opus', 'audio/ogg', 'recording.ogg', opus],
  ['audio/x-m4a', 'audio/mp4', 'recording.m4a', mp4],
  ['video/mp4', 'audio/mp4', 'recording.mp4', mp4],
 ];
 for (const [declaredType, mediaType, name, body] of aliases) {
  assert.equal((await prepareAssetUpload({ body, name, declaredType })).mediaType, mediaType);
  await assert.rejects(prepareAssetUpload({ body: Buffer.from('not audio'), name, declaredType }), { statusCode: 415 });
  await assert.rejects(prepareAssetUpload({ body, name: 'wrong.txt', declaredType }), { statusCode: 415 });
 }
 const mixed = Buffer.from(mp4);
 mixed.write('vide', mixed.indexOf('mp4a'));
 await assert.rejects(prepareAssetUpload({ body: mixed, name: 'mixed.mp4', declaredType: 'video/mp4' }), { statusCode: 415 });
 const otherStream = Buffer.from(opus);
 otherStream[14] = 1;
 await assert.rejects(prepareAssetUpload({ body: Buffer.concat([opus, otherStream]), name: 'mixed.ogg', declaredType: 'application/ogg' }), { statusCode: 415 });
});


test('verified audio downloads support browser ranges without changing ordinary downloads or owner scope',options,t=>withFixture(t,async f=>{
 const chat=await f.createChat('Voice playback'),other=await f.createChat('Other owner');
 const agent=await f.createAgent(chat,'Speaker');
 const headers={'content-type':'application/octet-stream','x-ponderosa-filename':'voice.ogg','x-ponderosa-media-type':'audio/ogg'};
 for(const [owner,path] of [['agent',"/api/agents/"+agent.id],['chat',"/api/conversations/"+chat.id]]){
  const asset=f.ok(await f.api('POST',path+'/attachments',opus,headers));
  const url=path+'/assets/'+asset.id+'/download';
  const full=await f.api('GET',url);
  assert.equal(full.status,200,owner);assert.deepEqual(full.rawBody,opus);
  assert.match(full.headers['content-disposition'],/^attachment/);
  assert.match(full.headers['content-type'],/^application\/octet-stream/);
  const inline=await f.api('GET',url+'?playback=audio',undefined,{range:'bytes=0-1'});
  assert.equal(inline.status,206);assert.deepEqual(inline.rawBody,opus.subarray(0,2));
  assert.equal(inline.headers['content-range'],'bytes 0-1/'+opus.length);
  assert.equal(inline.headers['content-type'],'audio/ogg');assert.equal(inline.headers['content-disposition'],'inline');
  assert.equal(inline.headers['x-content-type-options'],'nosniff');
  for(const [range,start,end] of [['bytes=2-',2,opus.length],['bytes=-4',opus.length-4,opus.length],['bytes=0-99999',0,opus.length]]){
   const res=await f.api('GET',url+'?playback=audio',undefined,{range});
   assert.equal(res.status,206);assert.deepEqual(res.rawBody,opus.subarray(start,end));
  }
  const unsat=await f.api('GET',url,undefined,{range:'bytes='+opus.length+'-'});
  assert.equal(unsat.status,416);assert.equal(unsat.headers['content-range'],'bytes */'+opus.length);
  for(const range of ['bytes=0-1,3-4','bytes=5-3','nonsense','bytes='+('9'.repeat(129))+'-']){
   const res=await f.api('GET',url,undefined,{range});assert.equal(res.status,200);assert.deepEqual(res.rawBody,opus);
  }
  const ifRange=await f.api('GET',url,undefined,{range:'bytes=0-1','if-range':'"unknown"'});
  assert.equal(ifRange.status,200);assert.deepEqual(ifRange.rawBody,opus);
  assert.equal((await f.api('GET','/api/conversations/'+other.id+'/assets/'+asset.id+'/download?playback=audio',undefined,{range:'bytes=0-1'})).status,404);
 }
 const text=f.ok(await f.api('POST','/api/conversations/'+chat.id+'/attachments',Buffer.from('not audio'),{'content-type':'application/octet-stream','x-ponderosa-filename':'note.txt','x-ponderosa-media-type':'text/plain'}));
 assert.equal((await f.api('GET','/api/conversations/'+chat.id+'/assets/'+text.id+'/download?playback=audio')).status,404);
}));


test('duplicate wire-level Range headers never expose an unchecked multipart response',options,t=>withFixture(t,async f=>{
 const chat=await f.createChat('Range headers');
 const asset=f.ok(await f.api('POST','/api/conversations/'+chat.id+'/attachments',opus,{'content-type':'application/octet-stream','x-ponderosa-filename':'voice.ogg','x-ponderosa-media-type':'audio/ogg'}));
 const address=await f.listen();
 const url=address+'/api/conversations/'+chat.id+'/assets/'+asset.id+'/download?playback=audio';
 // A raw header list suppresses Node's automatic Host header. Supply it so
 // this exercises the application instead of receiving an HTTP parser 400.
 const rawRequest=ranges=>new Promise((resolve,reject)=>{
  const req=request(url,{headers:['Host',new URL(url).host,...ranges]},res=>{
   const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));res.on('error',reject);
  });req.on('error',reject);req.end();
 });
 // Control proves the same raw HTTP path reaches the single-range handler.
 const single=await rawRequest(['Range','bytes=0-1']);
 assert.equal(single.status,206);assert.deepEqual(single.body,opus.subarray(0,2));
 assert.equal(single.headers['content-range'],'bytes 0-1/'+opus.length);
 const response=await rawRequest(['Range','bytes=0-1','Range','bytes=4-5']);
 assert.equal(response.status,200);assert.deepEqual(response.body,opus);
 assert.equal(response.headers['content-type'],'audio/ogg');
 assert.equal(response.headers['content-range'],undefined);
}));

test('voice metadata is bound to a draft upload receipt without changing audio bytes', options, t => withFixture(t, async f => {
 const chat = await f.createChat('Voice transcript draft'), other = await f.createChat('Other draft');
 const upload = '/api/conversations/' + chat.id + '/draft-attachments';
 const headers = {
  'content-type': 'application/octet-stream',
  'x-ponderosa-filename': 'recording.webm',
  'x-ponderosa-media-type': 'video/webm',
  'x-ponderosa-draft-owner': 'voice-review-owner',
  'idempotency-key': 'a'.repeat(64),
 };
 const send = (text, body = webm, name = 'recording.webm') => {
  const prefix = Buffer.from(text);
  return f.api('POST', upload, Buffer.concat([prefix, body]), {
   ...headers, 'x-ponderosa-filename': name, 'x-ponderosa-voice-transcript-bytes': String(prefix.length),
  });
 };
 const first = f.ok(await send('Reviewed café.'));
 assert.equal(first.voiceTranscript, 'Reviewed café.');
 assert.deepEqual(f.ok(await send('Reviewed café.')), first);
 assert.equal((await send('Different transcript.')).status, 409);
 assert.equal((await send('Reviewed café.', Buffer.from('not audio'), 'wrong.txt')).status, 415);
 assert.deepEqual((await f.api('GET', first.downloadUrl)).rawBody, webm);
 assert.equal((await f.api('GET', first.downloadUrl.replace(chat.id, other.id))).status, 404);
}));
