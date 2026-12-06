import { expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const repo = resolve(import.meta.dir, '../../../..');
test('installer verifies original Pi before mutations and preserves existing config', () => {
  const root = mkdtempSync(join(tmpdir(), 'iyen-pi-install-'));
  try {
    const bin = join(root, 'bin'), src = join(root, 'source'), pkg = join(root, 'upstream');
    for (const p of [bin, join(src, '.git'), pkg]) mkdirSync(p, { recursive: true });
    cpSync(join(repo, 'skills'), join(src, 'skills'), { recursive: true, filter: p => !p.includes('node_modules') });
    const executable = (path: string, body: string) => { writeFileSync(path, body); chmodSync(path, 0o755); };
    executable(join(bin, 'git'), '#!/bin/sh\ntouch "$FIXTURE_ROOT/git-called"\n');
    executable(join(bin, 'hc'), '#!/bin/sh\nexit 0\n');
    executable(join(bin, 'bun'), '#!/bin/sh\ncase "$1" in install|link) exit 0;; esac\nexec "$REAL_BUN" "$@"\n');
    executable(join(bin, 'pi'), '#!/bin/sh\ntouch "$FIXTURE_ROOT/senpi-called"\nexit 1\n');
    // Stands in for `npm install --prefix P PKG`: links the fixture package CLI into P.
    executable(join(bin, 'npm'), '#!/bin/sh\ntouch "$FIXTURE_ROOT/npm-called"\nwhile [ "$1" != --prefix ]; do shift; done\nmkdir -p "$2/node_modules/.bin" && ln -s "$FIXTURE_ROOT/upstream/cli.mjs" "$2/node_modules/.bin/pi"\n');
    executable(join(pkg, 'cli.mjs'), '#!/usr/bin/env node\nconsole.log("1.8.0");\n');
    symlinkSync(join(pkg, 'cli.mjs'), join(bin, 'original-pi'));
    writeFileSync(join(pkg, 'other.mjs'), '');
    const metadata = (name: string, version: string, entry = 'cli.mjs') => writeFileSync(join(pkg, 'package.json'), JSON.stringify({name, version, bin: {pi: entry}}));
    const config = join(root, 'config', 'pi.json');
    const run = (binary = join(bin, 'original-pi')) => Bun.spawnSync(['bash', join(repo, 'install.sh')], {cwd: root, env: {...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE_ROOT: root, REAL_BUN: process.execPath, DORI_SRC: src, SKILLS_DIR: join(root, 'links'), IYEN_PI_CONFIG: config, IYEN_PI_STATE_DIR: join(root, 'state'), IYEN_PI_PREFIX: join(root, 'prefix'), IYEN_PI_BINARY: binary}});
    metadata('@earendil-works/pi-coding-agent', '1.8.0');
    expect(run('pi').exitCode).not.toBe(0);
    for (const [name, version, entry] of [['senpi', '1.8.0', 'cli.mjs'], ['@earendil-works/pi-coding-agent', '1.9.0', 'cli.mjs'], ['@earendil-works/pi-coding-agent', '1.8.0', 'other.mjs'], ['@earendil-works/pi-coding-agent', '1.8.1', 'cli.mjs']]) {
      metadata(name!, version!, entry!); expect(run().exitCode).not.toBe(0);
    }
    expect(existsSync(join(root, 'git-called'))).toBe(false); expect(existsSync(config)).toBe(false);
    metadata('@earendil-works/pi-coding-agent', '1.8.0');
    const result = run(); expect(result.stderr.toString()).toBe(''); expect(result.exitCode).toBe(0);
    const saved = JSON.parse(readFileSync(config, 'utf8'));
    expect(saved.local.binary).toBe(join(bin, 'original-pi')); expect(saved.local.node.startsWith('/')).toBe(true); expect(saved.runtime.kind).toBe('pi');
    writeFileSync(config, '{"preserve":true}\n'); expect(run().exitCode).toBe(0); expect(readFileSync(config, 'utf8')).toBe('{"preserve":true}\n');
    expect(existsSync(join(root, 'npm-called'))).toBe(false);
    // Without IYEN_PI_BINARY the installer puts upstream Pi in its own prefix, never PATH's pi.
    rmSync(config); expect(run('').exitCode).toBe(0);
    expect(existsSync(join(root, 'npm-called'))).toBe(true);
    expect(JSON.parse(readFileSync(config, 'utf8')).local.binary).toBe(join(root, 'prefix', 'node_modules', '.bin', 'pi'));
    expect(existsSync(join(root, 'senpi-called'))).toBe(false);
  } finally { rmSync(root, {recursive: true, force: true}); }
});
