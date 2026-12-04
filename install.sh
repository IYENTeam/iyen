#!/usr/bin/env bash
# Installs the Iyen and dori-mode skills and the `dori` and `iyen` CLIs.
# Usage: curl -fsSL https://raw.githubusercontent.com/changeroa/iyen/main/install.sh | bash
# Needs: git, bun 1.3+, Python 3, Node.js, native Pi, hc. Optional env: DORI_SRC (clone dir), SKILLS_DIR (skill links), IYEN_PI_CONFIG (Pi config). Required: IYEN_PI_BINARY (absolute upstream CLI).
set -euo pipefail

repo="https://github.com/changeroa/iyen.git"
src="${DORI_SRC:-$HOME/.dori/src}"
skills="${SKILLS_DIR:-$HOME/.agents/skills}"

command -v bun >/dev/null || { echo "bun is required: https://bun.sh" >&2; exit 1; }
command -v python3 >/dev/null || { echo "Python 3 is required for the process-safe attachment fence" >&2; exit 1; }
command -v git >/dev/null || { echo "git is required" >&2; exit 1; }
command -v node >/dev/null || { echo "Node.js is required for the native Pi host" >&2; exit 1; }
command -v hc >/dev/null || { echo "Herdr Core (hc) is required" >&2; exit 1; }
# Never discover `pi` from PATH: SenPI may own that command on this machine.
pi_binary="${IYEN_PI_BINARY:-}"
[ -n "$pi_binary" ] && [ -x "$pi_binary" ] || { echo "Set IYEN_PI_BINARY to the absolute upstream @earendil-works/pi-coding-agent 1.8.x executable (see README.md)" >&2; exit 1; }
case "$pi_binary" in /*) ;; *) echo "IYEN_PI_BINARY must be an absolute executable path" >&2; exit 1 ;; esac
node_binary="$(command -v node)"
# Keep package identity, entry and version checks aligned with src/pi/host.mjs.
"$node_binary" --input-type=module - "$pi_binary" <<'NODE'
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
try {
  const executable = realpathSync(process.argv[2]);
  let root = dirname(executable), verified = false;
  for (;;) {
    if (existsSync(join(root, 'package.json'))) {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (pkg.name !== '@earendil-works/pi-coding-agent' || !/^1\.8\.\d+$/.test(pkg.version))
        throw new Error('Only upstream @earendil-works/pi-coding-agent 1.8.x is supported; Senpi/OMP are rejected');
      if (realpathSync(join(root, pkg.bin?.pi || 'dist/bundle/cli.js')) !== executable)
        throw new Error('Configured Pi must be the upstream package CLI entry');
      const version = spawnSync(process.execPath, [executable, '--version'], { encoding: 'utf8', timeout: 30000 });
      if (version.status !== 0 || version.stdout.trim() !== pkg.version)
        throw new Error('Upstream Pi CLI version verification failed');
      verified = true;
      break;
    }
    const parent = dirname(root); if (parent === root) break; root = parent;
  }
  if (!verified) throw new Error('Cannot verify upstream Pi package identity');
} catch (error) { console.error(error.message); process.exit(1); }
NODE

if [ -e "$src/.git" ]; then git -C "$src" pull --ff-only --quiet; else git clone --quiet --depth 1 "$repo" "$src"; fi

mkdir -p "$skills"
for skill in dori-mode iyen; do
  if [ -e "$skills/$skill" ] && [ ! -L "$skills/$skill" ]; then
    echo "$skills/$skill exists and is not a link; leaving it alone" >&2
  else
    ln -sfn "$src/skills/$skill" "$skills/$skill"
  fi
done

(cd "$src/skills/dori-mode/scripts" && bun install --frozen-lockfile --silent && bun link --silent)

config="$(bun -e 'const { piConfigPath } = await import(process.argv[1]); console.log(piConfigPath())' "$src/skills/dori-mode/scripts/src/pi/config.ts")"
mkdir -p "$(dirname "$config")"
if [ ! -f "$config" ]; then
  IYEN_PI_BINARY="$pi_binary" bun -e 'const [modulePath, path, binary, node] = process.argv.slice(1); const { loadPiConfig } = await import(modulePath); const config = await loadPiConfig(); config.local = { ...config.local, binary, node }; await Bun.write(path, JSON.stringify({ ...config.common, runtime: { ...config.common.runtime, kind: "pi" }, local: config.local, machines: config.machines }, null, 2) + "\n")' "$src/skills/dori-mode/scripts/src/pi/config.ts" "$config" "$pi_binary" "$node_binary"
else
  echo "Preserved existing config: $config; verify its local.binary and machine paths before startup" >&2
fi
chmod +x "$src/skills/dori-mode/scripts/src/iyen.ts"

echo "Installed. Skills: $skills/iyen, $skills/dori-mode  CLI: iyen (Pi), dori (Pi compatibility alias)  Pi config: $config"
echo "Next: configure $config; run iyen doctor and iyen serve, then iyen pi --model MODEL --effort LEVEL [--on MACHINE --cwd DIR]."
echo "Pi watchdog: iyen watchdog status; iyen watchdog once."
