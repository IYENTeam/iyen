import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const host = resolve(import.meta.dir, '../src/pi/host.mjs');
const fixtures: { dir: string; process?: ReturnType<typeof spawn> }[] = [];
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until<T>(fn: () => T | Promise<T>, timeout = 5000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await fn(); if (value) return value as NonNullable<T>; await delay(20); }
  throw new Error('Condition timed out');
}
function command(argv: string[], input: unknown = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done, fail) => {
    const p = spawn('node', argv, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = ''; p.stdout.on('data', b => out += b); p.stderr.on('data', b => err += b);
    p.on('error', fail); p.on('exit', code => done({ code, out, err })); p.stdin.end(JSON.stringify(input));
  });
}
function fixture(binary?: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'iyen-pi-host-')));
  const state = { dir, process: undefined as ReturnType<typeof spawn> | undefined }; fixtures.push(state);
  const pkg = join(dir, 'upstream'); mkdirSync(pkg);
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.8.0', type: 'module', bin: { pi: 'cli.mjs' } }));
  writeFileSync(join(pkg, 'cli.mjs'), `import fs from 'node:fs'; import path from 'node:path';
const args=process.argv.slice(2); if(args.includes('--version')) {console.log('1.8.0');process.exit(0);}
const flag=n=>args.includes(n)?args[args.indexOf(n)+1]:undefined; const agent=flag('--agent-dir');
fs.writeFileSync(path.join(agent,'observed.json'),JSON.stringify({args,env:process.env}));
let tool; await (await import('file://'+flag('--extension'))).default({registerTool(t){tool=t}});
const sessionId=flag('--session-id')||'native-session'; const sessionFile=args.includes('--session')?flag('--session'):path.join(flag('--session-dir'),sessionId+'.jsonl');
let count=fs.existsSync(sessionFile)?fs.readFileSync(sessionFile,'utf8').trim().split('\\n').length:0, busy=false;
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
let buffer='';process.stdin.setEncoding('utf8');process.stdin.on('end',()=>process.exit(0));
process.stdin.on('data',b=>{buffer+=b;let i;while((i=buffer.indexOf('\\n'))>=0){const line=buffer.slice(0,i);buffer=buffer.slice(i+1);if(line)handle(JSON.parse(line));}});
function handle(r){
 const ok=data=>send({id:r.id,type:'response',command:r.type,success:true,data});
 if(r.type==='get_state') return ok({sessionId,sessionFile,isStreaming:busy,thinkingLevel:flag('--thinking'),model:{id:flag('--model')}});
 if(r.type==='clear_queue') return ok({steering:[],followUp:[]});
 if(r.type==='abort'){busy=false;send({type:'agent_settled',aborted:true});return ok();}
 if(r.type==='extension_ui_response'){fs.writeFileSync(path.join(agent,'approval.json'),JSON.stringify(r));return;}
 if(r.type==='prompt'){
  if(busy && r.streamingBehavior==='steer'){
    ok({disposition:'queued'});
    setTimeout(()=>fs.appendFileSync(sessionFile,JSON.stringify({type:'message',id:'user-'+(++count),message:{role:'user',content:r.message}})+'\\n'),250);
    return;
  }
  if(r.message==='NO_RECEIPT')return send({id:r.id,type:'response',command:'prompt',success:false,error:'Injected acceptance uncertainty'});
  fs.mkdirSync(path.dirname(sessionFile),{recursive:true});
  if(!fs.existsSync(sessionFile))fs.writeFileSync(sessionFile,JSON.stringify({type:'session',id:sessionId,cwd:process.cwd()})+'\\n');
  fs.appendFileSync(sessionFile,JSON.stringify({type:'message',id:'user-'+(++count),message:{role:'user',content:[{type:'text',text:r.message}]}})+'\\n');
  busy=true;send({type:'agent_start'});ok({disposition:'started'});
  if(r.message==='UI')send({type:'extension_ui_request',id:'ask',method:'confirm',title:'Proceed?'});
  if(r.message==='TOOL')tool.execute('native-tool',{action:'report',args:{text:'native'}},undefined).then(result=>fs.writeFileSync(path.join(agent,'tool.json'),JSON.stringify(result)));
 }
}
`);
  mkdirSync(join(dir, 'agent'));
  const spec = { agentDir: join(dir, 'agent'), key: 'lane-a', instance: 'instance-a', cwd: dir, binary: binary || join(pkg, 'cli.mjs'), model: 'openai/gpt-4o-mini', effort: 'low', role: 'lane', controlDir: join(dir, 'control') };
  let out = '', err = '';
  const start = async () => {
    state.process = spawn('node', [host, 'serve', Buffer.from(JSON.stringify(spec)).toString('base64url')], {
      env: { ...process.env, HOME: dir, PI_CODING_AGENT_DIR: join(dir, 'ambient-agent'), CODEX_HOME: '/never-inherit', OMP_CONFIG: '/never-inherit', NODE_OPTIONS: '', PI_OFFLINE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    state.process.stdout!.on('data', b => out += b); state.process.stderr!.on('data', b => err += b);
    await until(() => {
      if (state.process!.exitCode !== null) throw new Error(`Host exited: ${err}`);
      if (!existsSync(join(spec.controlDir, 'host.json'))) return false;
      return JSON.parse(readFileSync(join(spec.controlDir, 'host.json'), 'utf8')).pid === state.process!.pid;
    });
  };
  const call = async (action: string, args: unknown = {}, instance = spec.instance) => {
    const r = await command([host, 'call', spec.controlDir, instance, action], args);
    if (r.code !== 0) throw new Error(r.err); return JSON.parse(r.out);
  };
  const stop = async () => { await call('stop'); await until(() => state.process!.exitCode !== null || state.process!.signalCode !== null); };
  return { dir, spec, start, call, stop, stdin: (text: string) => state.process!.stdin!.write(text + '\n'), output: () => out, process: () => state.process! };
}
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    if (f.process && f.process.exitCode === null && f.process.signalCode === null) { f.process.kill('SIGTERM'); await delay(150); if (f.process.exitCode === null) f.process.kill('SIGKILL'); }
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('subprocess host persists exact session receipts, isolates resources and fences pause/release', async () => {
  const f = fixture(); await f.start();
  const snap = await f.call('inspect'); expect(snap).toMatchObject({ sessionId: 'native-session', key: 'lane-a', model: f.spec.model, effort: 'low', held: false, inputReady: true });
  const observed = JSON.parse(readFileSync(join(f.spec.agentDir, 'observed.json'), 'utf8'));
  expect(observed.env.CODEX_HOME).toBeUndefined(); expect(observed.env.OMP_CONFIG).toBeUndefined();
  expect(observed.env.PI_CODING_AGENT_DIR).toBe(f.spec.agentDir);
  expect(observed.args).toContain('--extension');
  for (const flag of ['--no-extensions', '--no-mcp', '--no-skills', '--no-context-files']) expect(observed.args).not.toContain(flag);
  const text = 'exact \u2028 text\nwith newline'; const receipt = await f.call('input', { operationId: 'op-1', text });
  expect(receipt.turnId).toBe('pi-entry:native-session:user-1');
  expect(await f.call('input', { operationId: 'op-1', text })).toEqual(receipt);
  expect(await f.call('operation', { operationId: 'op-1', text })).toEqual(receipt);
  await expect(f.call('input', { operationId: 'op-1', text: 'changed' })).rejects.toThrow('different text');
  expect(await f.call('operation', { operationId: 'never' })).toEqual({});
  expect(await f.call('hold')).toMatchObject({ held: true, state: 'idle', inputReady: false });
  await expect(f.call('input', { operationId: 'blocked', text: 'task' })).rejects.toThrow('held');
  expect(await f.call('release')).toMatchObject({ held: false, inputReady: true });
  await f.call('input', { operationId: 'op-2', text }); await f.call('hold');
  expect(await f.call('operation', { operationId: 'op-1' })).toEqual(receipt);
  const entries = readFileSync(snap.sessionFile, 'utf8').trim().split('\n').map((line: string) => JSON.parse(line));
  expect(entries.filter((e: any) => e.message?.role === 'user')).toHaveLength(2);
  await expect(f.call('inspect', {}, 'wrong-instance')).rejects.toThrow('instance');
  const stale = 'dead-beef.json';
  writeFileSync(join(f.spec.controlDir, 'requests', stale), JSON.stringify({ instance: f.spec.instance, bootId: 'old-boot', action: 'input', args: { operationId: 'stale', text: 'never dispatch' } }));
  await until(() => existsSync(join(f.spec.controlDir, 'responses', stale)));
  expect(JSON.parse(readFileSync(join(f.spec.controlDir, 'responses', stale), 'utf8'))).toMatchObject({ ok: false });
  expect(await f.call('operation', { operationId: 'stale' })).toEqual({}); await f.stop();
});

test('subprocess host recovers receipts and holds across restart without replaying uncertain inputs', async () => {
  const f = fixture(); await f.start();
  const one = await f.call('input', { operationId: 'one', text: 'task' }); await f.call('hold'); await f.stop();
  await f.start(); expect(await f.call('inspect')).toMatchObject({ held: true, sessionId: 'native-session' });
  expect(await f.call('input', { operationId: 'one', text: 'task' })).toEqual(one);
  f.process().kill('SIGKILL'); await until(() => f.process().signalCode !== null); await f.start();
  expect(await f.call('operation', { operationId: 'one' })).toEqual(one); await f.call('release');
  await expect(f.call('input', { operationId: 'uncertain', text: 'NO_RECEIPT' })).rejects.toThrow('uncertainty');
  expect(await f.call('operation', { operationId: 'uncertain' })).toEqual({});
  await expect(f.call('input', { operationId: 'uncertain', text: 'NO_RECEIPT' })).rejects.toThrow('will not be replayed');
  await expect(f.call('input', { operationId: 'later', text: 'task' })).rejects.toThrow('unresolved'); await f.stop();
});

test('subprocess host relays native dialogs, scoped extension tools, CLI and hc terminal text', async () => {
  const f = fixture(); await f.start(); await f.call('input', { operationId: 'ui', text: 'UI' });
  expect(await f.call('inspect')).toMatchObject({ state: 'waiting_approval' });
  expect(await f.call('approvals')).toMatchObject([{ id: 'ask', request: { method: 'confirm' } }]);
  await expect(f.call('approval', { id: 'ask', response: { value: 'yes' } })).rejects.toThrow('method');
  await expect(f.call('approval', { id:'ask', response:true, expectedRequest:{ method:'confirm', title:'Different question' } })).rejects.toThrow('changed');
  await f.call('approval', { id: 'ask', response: true });
  await until(() => existsSync(join(f.spec.agentDir, 'approval.json')));
  expect(JSON.parse(readFileSync(join(f.spec.agentDir, 'approval.json'), 'utf8'))).toMatchObject({ type: 'extension_ui_response', id: 'ask', confirmed: true });
  await expect(f.call('approval', { id: 'ask', response: true })).rejects.toThrow('Unknown');
  await f.call('hold'); await f.call('release'); await f.call('input', { operationId: 'tool', text: 'TOOL' });
  const queued = await until(async () => { const q = await f.call('take-control'); return q.length ? q : false; });
  expect(queued).toMatchObject([{ id: 'native-tool', action: 'report', args: { text: 'native' } }]);
  expect(await f.call('take-control')).toEqual(queued);
  await f.call('finish-control', { id: queued[0].id, result: { recorded: true } });
  await until(() => existsSync(join(f.spec.agentDir, 'tool.json')));
  expect(await f.call('take-control')).toEqual([]);
  await expect(f.call('finish-control', { id: queued[0].id, result: { changed: true } })).rejects.toThrow('conflicts');
  const path = join(f.dir, 'report text');
  writeFileSync(path, 'CLI evidence');
  const argv = ['report', 'lane-a', '--kind', 'milestone', '--text-file=' + path, '--event-id', 'evt'];
  const proc = Bun.spawn([join(f.spec.controlDir, 'bin', 'iyen'), ...argv], {stdout:'pipe', stderr:'pipe'});
  const cliQueue = await until(async () => { const q = await f.call('take-control'); return q.length ? q : false; });
  expect(cliQueue[0]).toMatchObject({ action:'cli', args:{ argv, files:{ [path]: 'CLI evidence' } } });
  await f.call('finish-control', { id: cliQueue[0].id, result: { code:4, result:'held' } });
  expect(await proc.exited).toBe(4);
  expect(await new Response(proc.stdout).text()).toBe('held\n');
  await f.call('hold'); await f.call('release'); f.stdin('human terminal task');
  await until(() => f.output().includes('pi-entry:native-session:user-3'));
  f.stdin('/hold'); await until(async () => (await f.call('inspect')).held); await f.stop();
});

test('owner steering receives proof only after the queued native entry is written', async () => {
  const f = fixture(); await f.start();
  await f.call('input', {operationId:'work', text:'working'});
  expect(await f.call('inspect')).toMatchObject({inputReady:false, steerReady:true});
  expect(await f.call('input', {operationId:'correction', text:'new direction', steer:true})).toEqual({});
  const receipt = await until(async () => (await f.call('operation', {operationId:'correction',text:'new direction'})).turnId);
  expect(receipt).toBe('pi-entry:native-session:user-2');
  expect((await f.call('input',{operationId:'correction',text:'new direction',steer:true})).turnId).toBe(receipt);
  await f.stop();
});

test('failed turn observations use the native JSONL parent chain and redact provider details', async () => {
  const f = fixture(); await f.start();
  const receipt = await f.call('input', {operationId:'initial', text:'sample'});
  const { sessionFile } = await f.call('inspect');
  const entries = [
    {type:'message', id:'intermediate', parentId:'user-1', message:{role:'toolResult'}},
    {type:'message', id:'another-user', parentId:'user-1', message:{role:'user', content:'other'}},
    {type:'message', id:'failed', parentId:'intermediate', message:{role:'assistant', stopReason:'error', errorMessage:'private provider payload'}},
  ];
  writeFileSync(sessionFile, entries.map(row => JSON.stringify(row) + '\n').join(''), { flag:'a' });
  expect(await f.call('failures')).toEqual([{turnId:receipt.turnId, error:{message:'Pi provider returned an error'}}]);
  await f.stop();
});

test('host rejects Senpi and persisted session identity mismatch', async () => {
  const f = fixture(); writeFileSync(join(f.dir, 'upstream/package.json'), JSON.stringify({ name: '@code-yeongyu/senpi', version: '1.8.0', bin: { pi: 'cli.mjs' } }));
  await expect(f.start()).rejects.toThrow('Senpi/OMP');
  const good = fixture(); await good.start(); await good.call('input', { operationId: 'one', text: 'task' });
  const snap = await good.call('inspect'); const bytes = readFileSync(snap.sessionFile, 'utf8');
  writeFileSync(snap.sessionFile, bytes.replace('native-session', 'wrong-session'));
  await expect(good.call('operation', { operationId: 'one' })).rejects.toThrow('identity mismatch'); await good.stop();
});

const upstreamBinary = process.env.IYEN_PI_TEST_BINARY;
test.skipIf(!upstreamBinary)('real upstream 1.8 RPC boots isolated control and rejects missing credentials safely', async () => {
  const f = fixture(upstreamBinary); f.spec.effort = 'off'; await f.start(); const snap = await f.call('inspect'); expect(snap.binaryVersion).toMatch(/^1\.8\./);
  expect(snap.agentDir).toBe(f.spec.agentDir);
  await expect(f.call('input', { operationId: 'real', text: 'Host receipt smoke test' })).rejects.toThrow('No API key');
  expect(await f.call('operation', { operationId: 'real', text: 'Host receipt smoke test' })).toEqual({});
  await f.call('hold'); await f.stop();
}, 15000);


test.skipIf(!upstreamBinary)('real upstream persists exact user receipts with a native in-process provider and scoped tool', async () => {
  const f = fixture(upstreamBinary);
  let pkg = dirname(realpathSync(upstreamBinary!));
  while (!existsSync(join(pkg, 'package.json'))) pkg = dirname(pkg);
  const ai = pathToFileURL(resolve(pkg, '../pi-ai/dist/index.js')).href;
  mkdirSync(join(f.spec.agentDir, 'extensions'));
  const evidence = join(f.dir, 'native-tools.json');
  writeFileSync(join(f.spec.agentDir, 'extensions/fixture.js'), `
import {createAssistantMessageEventStream,getCurrentTools} from ${JSON.stringify(ai)};
import {writeFileSync} from 'node:fs';
export default function(pi) {
  pi.registerProvider('host-fixture', {name:'Host fixture',baseUrl:'http://unused.invalid',apiKey:'fixture-key',api:'host-fixture-api',models:[{type:'chat',id:'echo',name:'Echo',reasoning:true,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:32768,maxTokens:4096}],
    streamSimple(model,context) {
      writeFileSync(${JSON.stringify(evidence)},JSON.stringify(getCurrentTools(context.messages).map(t=>t.name)));
      const stream=createAssistantMessageEventStream();
      queueMicrotask(()=>{
        const message={role:'assistant',api:'host-fixture-api',provider:'host-fixture',model:'echo',timestamp:Date.now(),content:[],usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'pending'};
        stream.push({type:'start',partial:message});
        if (!context.messages.some(m=>m.role==='toolResult')) {
          const tool={type:'toolCall',id:'real-native-tool',name:'iyen_control',arguments:{action:'report',args:{text:'real upstream'}}};
          message.content.push(tool);stream.push({type:'toolcall_start',contentIndex:0,partial:message});
          stream.push({type:'toolcall_end',contentIndex:0,toolCall:tool,partial:message});
          message.stopReason='toolUse';stream.push({type:'done',reason:'toolUse',message});stream.end();return;
        }
        message.content.push({type:'text',text:''});stream.push({type:'text_start',contentIndex:0,partial:message});
        message.content[0].text='Native provider completed';stream.push({type:'text_delta',contentIndex:0,delta:message.content[0].text,partial:message});
        stream.push({type:'text_end',contentIndex:0,content:message.content[0].text,partial:message});
        message.stopReason='stop';stream.push({type:'done',reason:'stop',message});stream.end();
      });return stream;
    }
  });
}
`);
  f.spec.model = 'host-fixture/echo'; await f.start();
  const snap = await f.call('inspect');
  const receipt = await f.call('input', { operationId: 'real-receipt', text: 'Native upstream receipt with \u2028 Unicode' });
  expect(receipt.turnId).toStartWith(`pi-entry:${snap.sessionId}:`);
  await until(() => existsSync(evidence));
  expect(JSON.parse(readFileSync(evidence, 'utf8'))).toContain('iyen_control');
  const controls = await until(async () => { const q = await f.call('take-control'); return q.length ? q : false; });
  expect(controls[0]).toMatchObject({ id: 'real-native-tool', action: 'report', args: { text: 'real upstream' } });
  await f.call('finish-control', { id: controls[0].id, result: { recorded: true } });
  await until(async () => (await f.call('inspect')).inputReady);
  expect(await f.call('operation', { operationId: 'real-receipt' })).toEqual(receipt);
  const records = readFileSync(snap.sessionFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(records.some(e => e.type === 'message' && e.message.role === 'user' && receipt.turnId.endsWith(':' + e.id))).toBe(true);
  expect(records.some(e => e.type === 'message' && e.message.role === 'assistant')).toBe(true);
  await f.call('hold'); await f.stop(); await f.start();
  expect(await f.call('operation', { operationId: 'real-receipt' })).toEqual(receipt); await f.stop();
}, 15000);
