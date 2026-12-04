// Target-side launcher. The only Pi process is the ordinary interactive upstream TUI.
import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

const spec = JSON.parse(Buffer.from(process.argv[2], 'base64url').toString());
const executable = realpathSync(spec.binary);
let root = dirname(executable), pkg;
for (;;) {
  try { pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')); break; } catch {}
  const parent = dirname(root); if (parent === root) throw Error('Upstream Pi package not found'); root = parent;
}
if (pkg.name !== '@earendil-works/pi-coding-agent' || !/^1\.8\.\d+$/.test(pkg.version) ||
    realpathSync(join(root, pkg.bin?.pi || 'dist/bundle/cli.js')) !== executable) throw Error('Only official upstream Pi 1.8.x CLI is supported');
if (realpathSync(process.cwd()) !== spec.cwd) throw Error('Native Pi cwd mismatch');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CODEX|OMP|SENPI|DORI|IYEN|NODE_OPTIONS$|BUN_OPTIONS$)/.test(key)));
env.IYEN_PI_NATIVE = Buffer.from(JSON.stringify({ ...spec, binary: executable, binaryVersion: pkg.version })).toString('base64url');
if (spec.agentDir) env.PI_CODING_AGENT_DIR = spec.agentDir;
env.PATH = `${join(spec.controlDir, 'bin')}:${env.PATH || ''}`;
const child = spawn(process.execPath, [executable, ...(spec.agentDir ? ['--agent-dir', spec.agentDir] : []),
  '--append-system-prompt', join(spec.controlDir, 'instructions.md'), '--session-dir', join(spec.controlDir, 'sessions'), '--extension', join(spec.root, 'native-extension.mjs'),
  '--model', spec.model, '--thinking', spec.effort], { cwd: spec.cwd, env, stdio: 'inherit' });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { if (child.exitCode === null && child.signalCode === null) child.kill(signal); });
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
