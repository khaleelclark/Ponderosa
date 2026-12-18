import assert from "node:assert/strict";
import test from "node:test";
import { claudeCapabilityRestrictionArgs } from "../../packages/engines/dist/claude-stream-session.js";
import { codexCapabilityRuntimeOptions } from "../../packages/engines/dist/codex-app-server.js";

const restrictions = {
  restrictedCapabilityIds: ["provider.filesystem_write", "connector:codex:job-tracker"],
  restrictedConnectorNames: ["job-tracker"],
  filesystemWriteRestricted: true,
};

const disabled = { enabled: false };
const desktopDisabled = { cua_repl: disabled };

test("Codex write restrictions remove native desktop input and narrow the sandbox", () => {
  assert.deepEqual(codexCapabilityRuntimeOptions("workspace-write", restrictions, false), {
    sandboxMode: "read-only",
    config: {
      features: { computer_use: false },
      apps: { "job-tracker": disabled, ...desktopDisabled },
      mcp_servers: { "job-tracker": disabled, ...desktopDisabled },
    },
  });
  assert.deepEqual(codexCapabilityRuntimeOptions("workspace-write", undefined, false), {
    sandboxMode: "workspace-write",
  });
});

test("Codex Apps uses its feature switch without inventing an MCP transport", () => {
  const builtin = { restrictedCapabilityIds: [], restrictedConnectorNames: ["codex_app"], filesystemWriteRestricted: false };
  assert.deepEqual(codexCapabilityRuntimeOptions("workspace-write", builtin, false), {
    sandboxMode: "workspace-write",
    config: { features: { apps: false } },
  });
});

test("Mac and explicitly desktop-restricted Runs disable native CUA even without a managed tool", () => {
  const expected = {
    sandboxMode: "workspace-write",
    config: { features: { computer_use: false }, apps: desktopDisabled, mcp_servers: desktopDisabled },
  };
  assert.deepEqual(codexCapabilityRuntimeOptions("workspace-write", undefined, true), expected);
  assert.deepEqual(codexCapabilityRuntimeOptions("workspace-write", {
    restrictedCapabilityIds: ["computer.use"], restrictedConnectorNames: [], filesystemWriteRestricted: false,
  }, false), expected);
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
 session=await CodexAppServerSession.open({bin:process.execPath,signal:new AbortController().signal,agentId:randomUUID(),cwd:root,history:[],sandboxMode:'workspace-write',killGraceMs:100,capabilityRestrictions:capabilities,connectedToolApprovals:[{server:"cua_repl",tool:"click"}],...(resumed?{resumeSessionId:'fixture-thread'}:{}),onRuntimeSpawned:handle=>handles.push(handle)});
 const calls=(await readFile(path.join(root,'rpc.jsonl'),'utf8')).trim().split('\n').map(JSON.parse),call=calls.find(item=>item.method===(resumed?'thread/resume':'thread/start'));
 assert.equal(call.params.sandbox,'read-only');
 const disabled = { enabled: false };
 const cua = restricted === "cua_repl";
 const expectedMcp = {
   "job-tracker": disabled,
   cua_repl: cua && transport ? disabled : { ...disabled, command: process.execPath, args: ["--version"] },
   ...(!cua && transport ? { [restricted]: disabled } : {}),
 };
 const configRead = calls.findIndex(item=>item.method==="config/read");
 assert.ok(configRead >= 0 && configRead < calls.indexOf(call));
 assert.deepEqual(call.params.config, {
   features: { ...(!cua ? { apps: false } : {}), computer_use: false },
   apps: { "job-tracker": disabled, cua_repl: disabled },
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

test("native Computer Use dispatch accepts only the current thread and turn", { timeout: 20_000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "codex-desktop-turn-"));
  let session;
  t.after(async () => {
    await session?.close();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(path.join(root, "app-server"), `
    const fs = require('node:fs');
    const emit = message => process.stdout.write(JSON.stringify(message) + '\\n');
    const request = (id, threadId, turnId) => emit({
      id, method: 'item/tool/call',
      params: { tool: 'ponderosa_computer_use', threadId, turnId, arguments: { operation: 'inspect' } },
    });
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const message = JSON.parse(line);
      if (!message.method) {
        fs.appendFileSync('results.jsonl', line + '\\n');
        if (message.id === 103) {
          emit({ method: 'turn/completed', params: { threadId: 'owned', turn: { id: 'active', status: 'completed' } } });
          request(104, 'owned', 'active');
        }
        return;
      }
      if (message.id === undefined) return;
      let result = {};
      if (message.method.startsWith('thread/')) result = { thread: { id: 'owned' } };
      if (message.method === 'thread/goal/get') result = { goal: null };
      if (message.method === 'config/read') result = { config: {} };
      if (message.method === 'turn/start') {
        result = { turn: { id: 'active' } };
        emit({ method: 'turn/started', params: { threadId: 'owned', turn: result.turn } });
      }
      emit({ id: message.id, result });
      if (message.method === 'turn/start') {
        request(101, 'foreign', 'active');
        request(102, 'owned', 'old');
        request(103, 'owned', 'active');
      }
    });
  `);
  const dispatched = [];
  session = await CodexAppServerSession.open({
    bin: process.execPath, signal: new AbortController().signal, agentId: randomUUID(), cwd: root,
    history: [], sandboxMode: "workspace-write", killGraceMs: 100, onRuntimeSpawned() {},
    handleDynamicToolCall: async call => {
      dispatched.push(call.id);
      return { success: true, text: "Fixture frame receipt", imageUrl: "data:image/png;base64,AA==" };
    },
  });
  await session.startTurn({ kind: "user_message", prompt: "Inspect the harmless fixture" });
  const results = await until(async () => {
    try {
      const lines = (await readFile(path.join(root, "results.jsonl"), "utf8")).trim().split("\n");
      return lines.length === 4 && new Map(lines.map(line => {
        const { id, result } = JSON.parse(line);
        return [id, result];
      }));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return false;
    }
  }, "current and stale native tool receipts");
  assert.deepEqual(dispatched, ["103"]);
  for (const id of [101, 102, 104]) assert.equal(results.get(id)?.success, false, `rejected native request ${id}`);
  assert.deepEqual(results.get(103), { success: true, contentItems: [
    { type: "inputText", text: "Fixture frame receipt" },
    { type: "inputImage", imageUrl: "data:image/png;base64,AA==" },
  ] });
});
