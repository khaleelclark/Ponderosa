// Deferred source fixtures: synthetic handles, not provider/native exit qualification.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {readFileSync} from 'node:fs';
import {ProviderProcessAuthority} from '../../apps/server/dist/provider-process-authority.js';
import {readProviderExitEvidence,verifyRetainedProviderExitEvidence} from '../../packages/agents/dist/provider-exit-evidence.js';
function fixture(t){
 const db=new Database(':memory:');t.after(()=>db.close());
 for(const name of ['0002_provider_process_authority.sql','0022_provider_scope_authority.sql','0040_lifecycle_reconciliation.sql'])db.exec(readFileSync(new URL(`../../packages/agents/src/schema/${name}`,import.meta.url),'utf8'));
 db.exec(`CREATE TABLE conversations(id TEXT PRIMARY KEY,project_id TEXT);
 CREATE TABLE agents(id TEXT PRIMARY KEY,project_id TEXT,conversation_id TEXT,deleted_at TEXT);
 CREATE TABLE scheduler_runs(id TEXT PRIMARY KEY,project_id TEXT,agent_id TEXT,status TEXT,fencing_token INTEGER);
 INSERT INTO conversations VALUES('chat','project');INSERT INTO agents VALUES('agent','project','chat',NULL);
 INSERT INTO scheduler_runs VALUES('run','project','agent','completed',1);`);
 let alive=true,fail=false;
 const handle={processIdentity:{pid:424242,pgid:424242,birthMarker:'synthetic-birth'},isAlive:()=>alive,close:async()=>{if(fail)throw Error('unobserved');alive=false;}};
 const authority=new ProviderProcessAuthority(db,'worker');
 // Replace only the recovery seam. No OS observation is claimed by these fixtures.
 authority.recover=()=>handle;
 const scope={purpose:'provider Run',projectId:'project',agentId:'agent',runId:'run',runFence:1};
 const input={projectId:'project',conversationId:'chat',participants:[{agentId:'agent',runIds:['run']}]};
 const count=kind=>db.prepare('SELECT count(*) n FROM host_lifecycle_commits WHERE kind=?').get(kind).n;
 return {db,handle,authority,scope,input,count,setFail:value=>{fail=value;},exit:()=>{alive=false;}};
}
test('actual registration/close hooks retain exact immutable evidence and survive owner cleanup',async t=>{
 const f=fixture(t);f.authority.register(f.handle,f.scope);
 assert.throws(()=>f.authority.readExitEvidence(f.input),/live|unknown/);
 f.setFail(true);await assert.rejects(f.authority.terminateAgents(new Set(['agent']),'fixture drain'),/pending/);
 assert.equal(f.count('provider-process-exit'),0);assert.equal(f.authority.count(),1);
 f.setFail(false);await f.authority.terminateAgents(new Set(['agent']),'fixture drain');
 const evidence=f.authority.readExitEvidence(f.input);
 assert.equal(evidence.receipts[0].receipt.result,'observed_exited');
 assert.equal(evidence.receipts[0].receipt.registrations[0].registration.runFence,1);
 assert.deepEqual(f.authority.readExitEvidence({...f.input,expectedRevision:evidence.revision}),evidence);
 assert.throws(()=>f.db.prepare("DELETE FROM host_lifecycle_commits WHERE kind='provider-process-exit'").run(),/immutable/);
 f.db.exec('DELETE FROM scheduler_runs;DELETE FROM agents;DELETE FROM conversations;');
 verifyRetainedProviderExitEvidence(f.db,evidence);
 assert.throws(()=>readProviderExitEvidence(f.db,f.input),/precleanup/);
 const corrupt=structuredClone(evidence);corrupt.receipts[0].receipt.result='operator-says-exited';
 assert.throws(()=>verifyRetainedProviderExitEvidence(f.db,corrupt),/hash/);
});
test('whole Run/member inventory, lifetime rebinding and revision checks fail closed',async t=>{
 const f=fixture(t);f.authority.register(f.handle,f.scope);
 f.db.exec("INSERT INTO scheduler_runs VALUES('run2','project','agent','completed',2)");
 f.authority.register(f.handle,{...f.scope,runId:'run2',runFence:2});
 f.exit();f.authority.pruneExited();
 assert.throws(()=>readProviderExitEvidence(f.db,f.input),/Run inventory/);
 const input={...f.input,participants:[{agentId:'agent',runIds:['run','run2']}]};
 const evidence=readProviderExitEvidence(f.db,input);
 assert.equal(evidence.receipts.length,1);assert.equal(evidence.receipts[0].receipt.registrations.length,2);
 f.db.exec("UPDATE scheduler_runs SET status='cancelled',fencing_token=3 WHERE id='run2'");
 const cancelled=readProviderExitEvidence(f.db,input);assert.equal(cancelled.runs.find(r=>r.runId==='run2').fence,3);
 assert.throws(()=>readProviderExitEvidence(f.db,{...input,expectedRevision:evidence.revision}),/revision/);
 f.db.exec("UPDATE scheduler_runs SET status='outcome_unknown' WHERE id='run2'");
 assert.throws(()=>readProviderExitEvidence(f.db,input),/live|unknown/);
 f.db.exec("UPDATE scheduler_runs SET status='completed' WHERE id='run2';INSERT INTO agents VALUES('other','project','chat',NULL)");
 assert.throws(()=>readProviderExitEvidence(f.db,input),/member inventory/);
 f.db.exec("DELETE FROM agents WHERE id='other'");
 assert.throws(()=>readProviderExitEvidence(f.db,{...input,expectedRevision:'stale'}),/revision/);
});
test('receipt persistence and caught authority-delete failure preserve the hold atomically',async t=>{
 const f=fixture(t);f.authority.register(f.handle,f.scope);f.exit();
 f.db.exec("CREATE TRIGGER reject_exit BEFORE INSERT ON host_lifecycle_commits WHEN NEW.kind='provider-process-exit' BEGIN SELECT RAISE(ABORT,'disk failure');END");
 assert.throws(()=>f.authority.pruneExited(),/disk failure/);assert.equal(f.authority.count(),1);
 assert.equal(f.count('provider-process-exit'),0);
 f.db.exec("DROP TRIGGER reject_exit;CREATE TRIGGER reject_delete BEFORE DELETE ON provider_process_authority BEGIN SELECT RAISE(ABORT,'held');END");
 assert.throws(()=>f.authority.pruneExited(),/held/);assert.equal(f.count('provider-process-exit'),0);
 f.db.exec('DROP TRIGGER reject_delete');f.authority.pruneExited();
 assert.equal(f.authority.count(),0);readProviderExitEvidence(f.db,f.input);
});
test('legacy unregistered authority can drain but cannot manufacture historical coverage',async t=>{
 const f=fixture(t);
 f.db.prepare('INSERT INTO provider_process_authority VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('legacy','old-worker','provider Run','project','agent','run',424242,424242,'legacy-birth',new Date().toISOString(),null);
 f.exit();f.authority.pruneExited();assert.equal(f.count('provider-process-exit'),1);
 assert.throws(()=>readProviderExitEvidence(f.db,f.input),/coverage missing/);
});
test('native Job lifetime requires actual retained handle observation; restart absence is insufficient',async t=>{
 const f=fixture(t),original=Object.getOwnPropertyDescriptor(process,'platform');
 Object.defineProperty(process,'platform',{value:'win32'});
 try{
  const owner={};f.authority.register(f.handle,f.scope,owner);
  assert.throws(()=>readProviderExitEvidence(f.db,f.input),/not been observed/);
  const restarted=new ProviderProcessAuthority(f.db,'new-worker');
  assert.equal(await restarted.recoverPreviousWorkers(),0);
  assert.throws(()=>readProviderExitEvidence(f.db,f.input),/not been observed/);
  f.setFail(true);await assert.rejects(f.authority.terminateAgents(new Set(['agent']),'native fixture'),/pending/);
  f.setFail(false);await f.authority.terminateAgents(new Set(['agent']),'native fixture');
  const evidence=readProviderExitEvidence(f.db,f.input);
  assert.equal(evidence.receipts[0].receipt.registrations[0].registration.process.kind,'native-job');
 }finally{Object.defineProperty(process,'platform',original);}
});

test('scope removal races require one fresh, authoritative observation', {skip:process.platform!=='linux'}, async t=>{
 const {randomUUID}=await import('node:crypto');
 const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const fs=(await import('node:fs/promises')).default;
 const {syncBuiltinESMExports}=await import('node:module');
 const {inspectScope}=await import('../../packages/engines/dist/systemd-scope-worker.js');
 const directory=mkdtempSync(join(tmpdir(),'ponderosa-scope-observation-'));
 const previousPath=process.env.PATH;
 process.env.PATH=directory+':'+previousPath;
 t.after(()=>{process.env.PATH=previousPath;rmSync(directory,{recursive:true,force:true});});
 const authorityId=randomUUID();
 const unit='ponderosa-agent-'+randomUUID()+'.scope';
 const response=(activeState='active', description='Ponderosa process authority '+authorityId)=>
   'LoadState=loaded\nActiveState='+activeState+'\nDescription='+description+'\nControlGroup=/fixture/'+unit+'\n';
 const missing='LoadState=not-found\nActiveState=inactive\nControlGroup=\n';
 const status=join(directory,'status');
 const originalRead=fs.readFile;
 const lookupCount=join(directory,'lookups');
 const {readFileSync}=await import('node:fs');
 writeFileSync(join(directory,'systemctl'),'#!/bin/sh\necho lookup >> "'+lookupCount+'"\ncat "'+status+'"\n', {mode:0o700});
 for(const [code,next,secondRead,expected] of [
   ['ENOENT',missing,null,false],
   ['ENODEV',missing,null,false],
   ['ENOENT',response(),'populated 0',false],
   ['ENODEV',response(),'populated 1',true],
   ['ENOENT',response('activating'),null,/registering/],
   ['ENODEV',response('active','wrong owner'),null,/ownership/],
   ['ENOENT','LoadState=error\n',null,/unit lookup inconclusive/],
   ['ENOENT',response(),null,/ENOENT.*ENOENT/],
   ['ENODEV',response(),null,/ENODEV.*ENODEV/],
   ['EACCES',missing,null,/cgroup.events.*EACCES/],
 ]) {
   writeFileSync(status,response());
   writeFileSync(lookupCount,'');
   let reads=0;
   fs.readFile=async (path,...args)=>{
     if(typeof path!=='string'||!path.endsWith('/'+unit+'/cgroup.events'))return originalRead(path,...args);
     if(++reads===1)writeFileSync(status,next);
     else if(secondRead!==null)return secondRead+'\n';
     throw Object.assign(Error('fixture removed cgroup'),{code});
   };
   syncBuiltinESMExports();
   try {
     const result=inspectScope({unit,authorityId});
     if(expected instanceof RegExp)await assert.rejects(result,expected);
     else assert.equal(await result,expected);
     assert.equal(readFileSync(lookupCount,'utf8').trim().split('\n').length,code==='EACCES'?1:2);
   } finally {fs.readFile=originalRead;syncBuiltinESMExports();}
 }
});

test('retired authentication and availability records are deduplicated without pruning a live group', {skip:process.platform!=='linux'}, async t=>{
 const {spawn}=await import('node:child_process');
 const {once}=await import('node:events');
 const {randomUUID}=await import('node:crypto');
 const {processBirthMarker}=await import('../../packages/engines/dist/process-termination.js');
 const {db,authority}=fixture(t);
 const insert=db.prepare('INSERT INTO provider_process_authority (id,worker_id,purpose,pid,pgid,birth_marker,scope_json,created_at) VALUES (?,?,?,?,?,?,?,?)');
 const child=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{detached:true,stdio:'ignore'});
 const exited=once(child,'exit');
 t.after(()=>{child.kill();});
 const birth=processBirthMarker(child.pid);
 assert.match(birth,/^linux:/);
 const auth='codex authentication diagnostic';
 const availability='codex availability diagnostic';
 const scope=process.env.PONDEROSA_TEST_SYSTEMD==='1'
   ? JSON.stringify({unit:'ponderosa-agent-'+randomUUID()+'.scope',authorityId:randomUUID()}) : null;
 insert.run('auth','worker',auth,child.pid,child.pid,birth,scope,new Date().toISOString());
 assert.equal(await authority.recheckDiagnostic(auth,assert.fail),0);
 assert.equal(authority.count({purpose:auth}),1);
 child.kill();
 await exited;
 const other=spawn(process.execPath,['-e',''],{detached:true,stdio:'ignore'});
 const otherBirth=processBirthMarker(other.pid);
 assert.match(otherBirth,/^linux:/);
 await once(other,'exit');
 insert.run('availability','worker',availability,other.pid,other.pid,otherBirth,scope,new Date().toISOString());
 for(const purpose of [auth,availability]){
   const first=authority.recheckDiagnostic(purpose,assert.fail);
   const second=authority.recheckDiagnostic(purpose,assert.fail);
   assert.equal(first,second);
   assert.equal(await first,1);
   assert.equal(await authority.recheckDiagnostic(purpose,assert.fail),0);
 }
 assert.equal(authority.count(),0);
});

test('inconclusive unit lookups share the single recovery attempt and require affirmative exit evidence', {skip:process.platform!=='linux'}, async t=>{
 const {randomUUID}=await import('node:crypto');
 const {mkdtempSync,readFileSync,writeFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const fs=(await import('node:fs/promises')).default;
 const {syncBuiltinESMExports}=await import('node:module');
 const {inspectScope}=await import('../../packages/engines/dist/systemd-scope-worker.js');
 const directory=mkdtempSync(join(tmpdir(),'ponderosa-scope-lookup-'));
 const previousPath=process.env.PATH;
 const warn=console.warn;
 const originalRead=fs.readFile;
 const evidence=[];
 process.env.PATH=directory+':'+previousPath;
 console.warn=line=>evidence.push(JSON.parse(line));
 t.after(()=>{
  process.env.PATH=previousPath;
  console.warn=warn;
  fs.readFile=originalRead;
  syncBuiltinESMExports();
  rmSync(directory,{recursive:true,force:true});
 });
 const count=join(directory,'lookups');
 writeFileSync(join(directory,'systemctl'), `#!/bin/sh
if [ -s "${count}" ]; then attempt=2; else attempt=1; fi
echo lookup >> "${count}"
exec /bin/sh "${directory}/attempt$attempt"
`, {mode:0o700});
 const authorityId=randomUUID();
 const unit='ponderosa-agent-'+randomUUID()+'.scope';
 const absent='LoadState=not-found\nActiveState=inactive\nSubState=dead\nControlGroup=\n';
 const missingGroup=absent.replace('ControlGroup=\n','');
 const loadedEmpty=`LoadState=loaded\nActiveState=inactive\nSubState=dead\nDescription=${unit}\nControlGroup=\n`;
 const withGroup=(state, owner=authorityId)=>
  `LoadState=loaded\nActiveState=${state}\nSubState=running\nDescription=Ponderosa process authority ${owner}\nControlGroup=/fixture/${unit}\n`;
 const success=output=>`printf '%s' '${output}'\n`;
 for(const [first, second, expected, attempts] of [
  [success(missingGroup), success(absent), false, 2],
  [success(loadedEmpty), success(absent), false, 2],
  [success(loadedEmpty), success(loadedEmpty), /inconclusive/, 2],
  [success(absent.replace('inactive','active')), success(missingGroup), /inconclusive/, 2],
  [success(absent.replace('dead','running')), success(absent), false, 2],
  [success(missingGroup), success(withGroup('active')), true, 2],
  [success(absent.replace('inactive','activating')), success(absent), /registering/, 1],
  [success(missingGroup), success(withGroup('active','wrong owner')), /ownership/, 2],
  [success(missingGroup), 'exec /bin/sleep 2', /unit lookup/, 2],
  [success(absent)+'exit 2', success(absent), /unit lookup/, 1],
  ['exec /bin/sleep 2', success(absent), /unit lookup/, 1],
 ]) {
  evidence.length=0;
  writeFileSync(count,'');
  writeFileSync(join(directory,'attempt1'),first);
  writeFileSync(join(directory,'attempt2'),second);
  fs.readFile=async (path,...args)=>String(path).endsWith('/'+unit+'/cgroup.events')
   ? 'populated 1\n' : originalRead(path,...args);
  syncBuiltinESMExports();
  const result=inspectScope({unit,authorityId});
  if(expected instanceof RegExp)await assert.rejects(result,expected);
  else assert.equal(await result,expected);
  assert.equal(readFileSync(count,'utf8').trim().split('\n').length,attempts);
  assert.deepEqual(evidence[0].lookups.map(item=>item.attempt),attempts===2?[1,2]:[1]);
  if(first===success(missingGroup)){
   assert.equal(evidence[0].lookups[0].controlGroup,'missing');
   assert.equal(evidence[0].lookups[0].subState,'dead');
   assert.equal(evidence[0].lookups[0].exitCode,0);
  }
  if(expected===false)assert.equal(evidence[0].lookups[1].outcome,'scope absent');
  if(first.includes('sleep')||second.includes('sleep')){
   assert.equal(evidence[0].lookups.at(-1).timedOut,true);
   assert.equal(evidence[0].lookups.at(-1).signal,'SIGKILL');
  }
 }
 for(const [first,second] of [[missingGroup,withGroup('active')],[withGroup('active'),missingGroup]]){
  evidence.length=0;
  writeFileSync(count,'');
  writeFileSync(join(directory,'attempt1'),success(first));
  writeFileSync(join(directory,'attempt2'),success(second));
  fs.readFile=async (path,...args)=>{
   if(!String(path).endsWith('/'+unit+'/cgroup.events'))return originalRead(path,...args);
   throw Object.assign(Error('fixture removed cgroup'),{code:'ENOENT'});
  };
  syncBuiltinESMExports();
  await assert.rejects(inspectScope({unit,authorityId}),/inconclusive.*ENOENT|ENOENT.*inconclusive/);
  assert.equal(evidence[0].lookups.length,2);
  assert.equal(readFileSync(count,'utf8'),'lookup\nlookup\n');
 }
});

test('a scope worker checks exit during a main-thread stall and rejects ambiguous or stale proof', {skip:process.platform!=='linux',timeout:10000}, async t=>{
 const {spawn}=await import('node:child_process');
 const {once}=await import('node:events');
 const {randomUUID}=await import('node:crypto');
 const {existsSync,mkdtempSync,rmSync,writeFileSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {processBirthMarker}=await import('../../packages/engines/dist/process-termination.js');
 const {db,authority}=fixture(t);
 const directory=mkdtempSync(join(tmpdir(),'ponderosa-scope-worker-'));
 const previousPath=process.env.PATH;
 const warn=console.warn;
 const evidence=[];
 const errors=[];
 const blocker=new Int32Array(new SharedArrayBuffer(4));
 const first=join(directory,'first');
 const release=join(directory,'release');
 const next=join(directory,'second');
 const marked=join(directory,'second-finished');
 const unit='ponderosa-agent-'+randomUUID()+'.scope';
 const authorityId=randomUUID();
 const purpose='codex authentication diagnostic';
 const scope=JSON.stringify({unit,authorityId});
 process.env.PATH=directory+':'+previousPath;
 console.warn=line=>evidence.push(JSON.parse(line));
 t.after(()=>{
   process.env.PATH=previousPath;
   console.warn=warn;
   rmSync(directory,{recursive:true,force:true});
 });
 writeFileSync(join(directory,'systemctl'),`#!/bin/sh
if [ -e "${first}" ]; then
  /bin/cat "${next}"
  touch "${marked}"
else
  touch "${first}"
  for i in $(seq 1 40); do
    [ ! -e "${release}" ] || break
    sleep 0.01
  done
  printf 'LoadState=not-found\\nActiveState=inactive\\n'
fi
`,{mode:0o700});
 const child=spawn(process.execPath,['-e',''],{detached:true,stdio:'ignore'});
 const birth=processBirthMarker(child.pid);
 assert.match(birth,/^linux:/);
 await once(child,'exit');
 const absent='LoadState=not-found\nActiveState=inactive\nSubState=dead\nControlGroup=\n';
 for(const [id,response,rebind,retired] of [
   ['resolved',absent,false,1],
   ['ambiguous','LoadState=loaded\nActiveState=inactive\nControlGroup=\n',false,0],
   ['stale',absent,true,0],
 ]){
   for(const file of [first,release,marked])rmSync(file,{force:true});
   writeFileSync(next,response);
   db.prepare('INSERT INTO provider_process_authority (id,worker_id,purpose,pid,pgid,birth_marker,scope_json,created_at) VALUES (?,?,?,?,?,?,?,?)')
     .run(id,'worker',purpose,child.pid,child.pid,birth,scope,new Date().toISOString());
   const pending=authority.recheckDiagnostic(purpose,error=>errors.push(error));
   await Promise.resolve();
   const startupDeadline=performance.now()+1500;
   while(!existsSync(first)&&performance.now()<startupDeadline)Atomics.wait(blocker,0,0,2);
   assert.ok(existsSync(first),'worker entered the first lookup before the stall');
   writeFileSync(release,'');
   Atomics.wait(blocker,0,0,650);
   assert.ok(existsSync(marked),'worker finished the second command while the main thread was blocked');
   if(rebind)db.prepare('UPDATE provider_process_authority SET project_id=? WHERE id=?').run('different-owner',id);
   assert.equal(await pending,retired);
   assert.equal(authority.count({purpose}),1-retired);
   const status=evidence.at(-1);
   assert.deepEqual(status.lookups.map(lookup=>lookup.attempt),[1,2]);
   assert.ok(status.lookups[1].elapsedMs<500);
   assert.equal(status.confirmed,id!=='ambiguous');
   db.prepare('DELETE FROM provider_process_authority WHERE id=?').run(id);
 }
 assert.equal(errors.length,1);
 assert.match(errors[0].message,/inconclusive/);
});
