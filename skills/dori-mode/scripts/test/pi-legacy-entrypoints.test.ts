import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Exercise the shipped dori executable, including its exit status and scope gate.
async function invoke(args: string[], scoped = false) {
  const dir = mkdtempSync(join(tmpdir(), "iyen-dori-pi-"));
  try {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], {
      env: { HOME: dir, PATH: dirname(process.execPath), IYEN_PI_CONFIG: join(dir, "installation/config.json"),
        ...(scoped ? { IYEN_PI_CONTEXT: join(dir, "missing-context.json") } : {}) },
      stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(existsSync(join(dir, "installation"))).toBe(false);
    return { code, out, err };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("dori help uses the Pi dispatcher without reading or creating an installation", async () => {
  const result = await invoke(["--help"]);
  expect(result.code).toBe(0);
  expect(result.out).toContain("native Pi messenger lead");
  expect(result.out).not.toContain("iyen codex");
  expect(result.out).not.toContain("iyen omp");
});

for (const command of ["serve", "session-host", "session-host-start", "codex", "omp"]) {
  test(`scoped dori refuses local ${command} before loading configuration`, async () => {
    const result = await invoke([command], true);
    expect(result.code).toBe(1);
    expect(result.err).toContain("Scoped context cannot invoke local command");
  });
}
