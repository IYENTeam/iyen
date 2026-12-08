import { randomUUID } from "node:crypto";

export const guestSandboxImage = "docker.io/library/node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54";
const docker = ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"];
const env = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", DOCKER_CONFIG: "/nonexistent" };

export const guestSandboxArgs = (name: string, script: string) => [
  ...docker, "run", "--rm", "-i", "--name", name, "--pull=never", "--network=none", "--read-only",
  "--user=65534:65534", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--ipc=none",
  "--memory=128m", "--memory-swap=128m", "--cpus=0.5", "--pids-limit=32", "--log-driver=none",
  "--entrypoint=/usr/local/bin/node", guestSandboxImage, "-e", script,
];

const worker = String.raw`
const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify([input.match(/\S+/gu)?.length ?? 0, Array.from(input).length]));
`;
let active = false;

export const isolatedTextStats = async (input: string): Promise<string | undefined> => {
  if (active || !input || input.length > 16_384 || process.platform !== "linux") return;
  active = true;
  const name = `iyen-guest-${randomUUID()}`;
  try {
    const child = Bun.spawn(guestSandboxArgs(name, worker), {
      cwd: "/", env, stdin: new Blob([input]), stdout: "pipe", stderr: "ignore", timeout: 10_000, killSignal: "SIGKILL",
    });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    if (code !== 0 || output.length > 32) return;
    const counts: unknown = JSON.parse(output);
    if (!Array.isArray(counts) || counts.length !== 2 || !counts.every(n => Number.isInteger(n) && n >= 0 && n <= input.length) || counts[0] > counts[1]) return;
    return `Text statistics: ${counts[0]} words; ${counts[1]} characters.`;
  } catch {
    return;
  } finally {
    // Killing the Docker CLI does not necessarily stop its container.
    try {
      await Bun.spawn([...docker, "rm", "--force", name], { cwd: "/", env, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 3_000, killSignal: "SIGKILL" }).exited;
    } catch { /* Docker may be unavailable. Never fall back to a host worker. */ }
    active = false;
  }
};
