#!/usr/bin/env node
// Disposable wrapper around *official* Pi. Only the model HTTP boundary is fake.
// PI_LIVE_BINARY is captured into generated wrappers by pi-live.test.ts.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, appendFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const profileOnly = process.argv[2] === '--serve-profile';
const binary = process.env.PI_LIVE_BINARY;
if (!profileOnly && !binary) throw new Error('PI_LIVE_BINARY must identify the installed upstream Pi');
const root = profileOnly ? null : mkdtempSync(join(tmpdir(), 'pi-live-provider-'));
const agentDir = profileOnly ? process.argv[3] : join(root, 'agent');
if (!agentDir?.startsWith('/')) throw new Error('Absolute isolated profile required');
mkdirSync(agentDir, { recursive: true, mode: 0o700 });
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(404).end(); return;
  }
  try {
    let raw = '';
    for await (const chunk of req) { raw += chunk; if (raw.length > 4_000_000) throw new Error('request too large'); }
    const body = JSON.parse(raw);
    if (body.model !== 'smoke' || body.stream !== true) throw new Error('unexpected model request');
    if (process.env.PI_LIVE_REQUEST_LOG) appendFileSync(process.env.PI_LIVE_REQUEST_LOG, JSON.stringify(body) + '\n');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunk = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      id: 'pi-live', object: 'chat.completion.chunk', created: 1, model: 'smoke',
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    chunk({ role: 'assistant', content: 'PI_LIVE_OK' });
    if (profileOnly && JSON.stringify(body.messages.at(-1)?.content ?? '').includes('IYEN_LIVE_HOLD_STREAM')) {
      writeFileSync(join(agentDir, 'stream-started'), '');
      const deadline = Date.now() + 25_000;
      while (!existsSync(join(agentDir, 'release-stream')) && Date.now() < deadline && !res.destroyed) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    chunk({}, 'stop');
    res.end('data: [DONE]\n\n');
  } catch (error) { res.writeHead(400).end(String(error)); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const address = server.address();
writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { 'pi-live': {
  baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'disposable-no-customer-key',
  models: [{ id: 'smoke', reasoning: true, input: ['text'], contextWindow: 32000, maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsReasoningEffort: true, thinkingFormat: 'openai' } }],
} } }));
writeFileSync(join(agentDir, 'auth.json'), '{}', { mode: 0o600 });
if (profileOnly) {
  writeFileSync(join(agentDir, 'ready.json'), JSON.stringify({ pid: process.pid, port: address.port }));
  const stop = () => { server.close(); server.closeAllConnections(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
} else {
  // Whitelist the environment: no customer credentials, extensions or Pi profile.
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: tmpdir(), PI_CODING_AGENT_DIR: agentDir, NO_COLOR: '1' };
  const args = process.argv.slice(2);
  const child = spawn(process.execPath, [binary, ...args, '--agent-dir', agentDir], { env, stdio: 'inherit' });
  process.on('SIGTERM', () => child.kill('SIGTERM'));
  process.on('SIGINT', () => child.kill('SIGINT'));
  child.on('error', error => { console.error(error); cleanup(1); });
  child.on('exit', code => cleanup(code ?? 1));
  let cleaned = false;
  function cleanup(code) {
    if (cleaned) return; cleaned = true;
    server.close(); server.closeAllConnections(); rmSync(root, { recursive: true, force: true });
    process.exitCode = code;
  }
}
