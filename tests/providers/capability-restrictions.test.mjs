import assert from "node:assert/strict";
import test from "node:test";
import { claudeCapabilityRestrictionArgs } from "../../packages/engines/dist/claude-stream-session.js";
import { codexCapabilityRuntimeOptions } from "../../packages/engines/dist/codex-app-server.js";

const restrictions = {
  restrictedCapabilityIds: ["provider.filesystem_write", "connector:codex:job-tracker"],
  restrictedConnectorNames: ["job-tracker"],
  filesystemWriteRestricted: true,
};

test("Codex restrictions narrow the sandbox and disable the connector in both provider namespaces", () => {
  assert.deepEqual(codexCapabilityRuntimeOptions("workspace-write", restrictions), {
    sandboxMode: "read-only",
    config: {
      apps: { "job-tracker": { enabled: false } },
      mcp_servers: { "job-tracker": { enabled: false } },
    },
  });
  assert.deepEqual(codexCapabilityRuntimeOptions("workspace-write", undefined), {
    sandboxMode: "workspace-write",
  });
});

test("Codex Apps uses its feature switch without inventing an MCP transport", () => {
  const builtin = { ...restrictions, restrictedConnectorNames: ["codex_app"] };
  assert.deepEqual(codexCapabilityRuntimeOptions("workspace-write", builtin), {
    sandboxMode: "read-only",
    config: { features: { apps: false } },
  });
});

test("Managed Mac Desktop disables native CUA without changing the shell sandbox", () => {
  const disabled = { cua_repl: { enabled: false } };
  assert.deepEqual(codexCapabilityRuntimeOptions("workspace-write", undefined, true), {
    sandboxMode: "workspace-write",
    config: { features: { computer_use: false }, apps: disabled, mcp_servers: disabled },
  });
});

test("Claude restrictions become explicit provider-native tool denies", () => {
  assert.deepEqual(claudeCapabilityRestrictionArgs(restrictions), [
    "--disallowedTools",
    "Bash,Edit,NotebookEdit,PowerShell,Write,mcp__job-tracker",
  ]);
  assert.deepEqual(claudeCapabilityRestrictionArgs(undefined), []);
});

// Exercise the actual adapter transports with inert local executables. No CLI
// login, provider account, model turn, shell command or network is involved.
const {mkdtemp,writeFile,readFile,rm}=await import('node:fs/promises');
const {tmpdir}=await import('node:os');
const path=await import('node:path');
const {randomUUID}=await import('node:crypto');
const {CodexAppServerSession}=await import('../../packages/engines/dist/codex-app-server.js');
const {ClaudeStreamSession}=await import('../../packages/engines/dist/claude-stream-session.js');
const {until}=await import('../shared/fixture.mjs');

const codexCases = [
 {name:"start disables generated Apps", restricted:"codex_app"},
 {name:"resume preserves the configured Apps transport", resumed:true, restricted:"codex_app", transport:{command:"/unused"}},
 {name:"start disables generated CUA with a complete inert transport", restricted:"cua_repl"},
 {name:"resume preserves the configured CUA transport", resumed:true, restricted:"cua_repl", transport:{url:"https://fixture.invalid/mcp"}},
];
for(const {name,resumed,restricted,transport} of codexCases)test(`Codex ${name}`,{timeout:20000},async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'codex-restriction-wire-')),handles=[];let session,passed=false;
 t.after(async()=>{try{await session?.close();for(const handle of handles){await handle.close();assert.equal(handle.isAlive(),false)}}finally{if(passed)await rm(root,{recursive:true,force:true});else t.diagnostic(`Retained adapter fixture: ${root}`)}});
 const configured = { unrestrained_fixture: { command: "/unused" }, ...(transport ? { [restricted]: transport } : {}) };
 await writeFile(path.join(root,'app-server'),`const fs=require('node:fs'),readline=require('node:readline');fs.writeFileSync('argv.json',JSON.stringify(process.argv.slice(2)));const lines=readline.createInterface({input:process.stdin});lines.on('line',line=>{const call=JSON.parse(line);fs.appendFileSync('rpc.jsonl',line+'\\n');if(call.id!==undefined)process.stdout.write(JSON.stringify({id:call.id,result:call.method==='config/read'?{config:{mcp_servers:${JSON.stringify(configured)}}}:call.method==='thread/goal/get'?{goal:null}:call.method.startsWith('thread/')?{thread:{id:'fixture-thread'}}:{}})+'\\n')});`);
 const capabilities = {...restrictions,restrictedConnectorNames:[...restrictions.restrictedConnectorNames,restricted]};
 session=await CodexAppServerSession.open({bin:process.execPath,signal:new AbortController().signal,agentId:randomUUID(),cwd:root,history:[],sandboxMode:'workspace-write',killGraceMs:100,capabilityRestrictions:capabilities,...(resumed?{resumeSessionId:'fixture-thread'}:{}),onRuntimeSpawned:handle=>handles.push(handle)});
 const calls=(await readFile(path.join(root,'rpc.jsonl'),'utf8')).trim().split('\n').map(JSON.parse),call=calls.find(item=>item.method===(resumed?'thread/resume':'thread/start'));
 assert.equal(call.params.sandbox,'read-only');
 const disabled = { enabled: false };
 const cua = restricted === "cua_repl";
 const expectedMcp = {
   "job-tracker": disabled,
   ...(cua || transport ? {
     [restricted]: cua && !transport ? { ...disabled, command: process.execPath, args: ["--version"] } : disabled,
   } : {}),
 };
 const configRead = calls.findIndex(item=>item.method==="config/read");
 assert.ok(configRead >= 0 && configRead < calls.indexOf(call));
 assert.deepEqual(call.params.config, {
   features: cua ? { computer_use: false } : { apps: false },
   apps: { "job-tracker": disabled, ...(cua ? { cua_repl: disabled } : {}) },
   mcp_servers: expectedMcp,
 });
 assert.equal(call.params.approvalPolicy,'never');
 const argv=JSON.parse(await readFile(path.join(root,'argv.json'),'utf8'));assert.ok(argv.includes('sandbox_mode="read-only"'));assert.equal(calls.some(item=>item.method==='turn/start'),false);passed=true;
});

test('Claude launches with one combined deny list so baseline and policy restrictions cannot overwrite each other',{timeout:20000,skip:process.platform==='win32'?'POSIX executable fixture; option translation remains platform-independent':false},async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'claude-restriction-wire-')),handles=[];let session,passed=false;
 t.after(async()=>{try{await session?.close();for(const handle of handles){await handle.close();assert.equal(handle.isAlive(),false)}}finally{if(passed)await rm(root,{recursive:true,force:true});else t.diagnostic(`Retained adapter fixture: ${root}`)}});
 const bin=path.join(root,'inert-claude');await writeFile(bin,"#!/usr/bin/env node\nrequire('node:fs').writeFileSync('argv.json',JSON.stringify(process.argv.slice(2)));process.stdin.resume();",{mode:0o700});
 session=new ClaudeStreamSession({bin,signal:new AbortController().signal,agentId:randomUUID(),cwd:root,history:[],permissionMode:'bypassPermissions',killGraceMs:100,capabilityRestrictions:restrictions,environment:{PATH:path.dirname(process.execPath)+path.delimiter+(process.env.PATH??'')},onRuntimeSpawned:handle=>handles.push(handle)});
 const argv=await until(async()=>{try{return JSON.parse(await readFile(path.join(root,'argv.json'),'utf8'))}catch{return false}},'inert adapter startup');
 assert.equal(argv.filter(value=>value==='--disallowedTools').length,1);const denied=argv[argv.indexOf('--disallowedTools')+1].split(',').sort();assert.deepEqual(denied,['Bash','Edit','NotebookEdit','PowerShell','Write','mcp__job-tracker'].sort());passed=true;
});
