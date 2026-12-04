import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../src/migrate.ts";

for (const kind of ["codex", "omp"]) test(`legacy ${kind} inventory preserves exact history and refuses apply`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "iyen-legacy-read-"));
  const previous = process.env.DORI_STATE_DIR;
  delete process.env.DORI_STATE_DIR;
  try {
    mkdirSync(join(dir, "lanes"));
    const configPath = join(dir, "config.json"), lanePath = join(dir, "lanes/lead.json");
    const config = JSON.stringify({ stateDir: dir, agentCommand: ["legacy-agent"] });
    const lane = JSON.stringify({ key: "lead", role: "lead", status: "working", session: "archival-id", thread: "slack:history", runtime: { kind, threadId: "old-id" }, history: [{ event: "retained" }] });
    writeFileSync(configPath, config); writeFileSync(lanePath, lane);
    expect(await migrate(false, configPath)).toMatchObject({ dryRun: true, lanes: [{ key: "lead", runtime: kind, status: "working", needsHandoff: true }] });
    await expect(migrate(true, configPath, { stoppedConfirmed: true, lanes: {} })).rejects.toThrow("read-only");
    expect(readFileSync(configPath, "utf8")).toBe(config);
    expect(readFileSync(lanePath, "utf8")).toBe(lane);
    expect(readdirSync(dir).sort()).toEqual(["config.json", "lanes"]);
  } finally {
    if (previous === undefined) delete process.env.DORI_STATE_DIR; else process.env.DORI_STATE_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
