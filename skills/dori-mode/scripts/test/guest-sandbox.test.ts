import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/config.ts";
import { guestSandboxArgs, isolatedTextStats } from "../src/pi/guest-sandbox.ts";

const config = (isolatedTextStats: unknown) => ({ ingress: [{ id: "slack", command: ["adapter"], owners: ["UOWNER"], slackWork: { isolatedTextStats } }] });

test("only a boolean can opt in to the guest container", () => {
  expect(parseConfig(config(true)).ingress[0]?.slackWork?.isolatedTextStats).toBe(true);
  expect(() => parseConfig(config("true"))).toThrow("Invalid Slack work policy");
});

test.skipIf(process.env.IYEN_TEST_GUEST_DOCKER !== "1")("guest container processes stdin without host files, environment or network access", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iyen-guest-test-"));
  const sentinel = join(dir, "private.txt");
  writeFileSync(sentinel, "test-only-private-data");
  try {
    const key = "IYEN_TEST_FAKE_CREDENTIAL";
    const script = `
      const fs = require('node:fs');
      process.stdout.write(JSON.stringify({
        hasCredential: Object.hasOwn(process.env, ${JSON.stringify(key)}),
        hasPrivateFile: fs.existsSync(${JSON.stringify(sentinel)}),
        hasDockerSocket: fs.existsSync('/var/run/docker.sock'),
        interfaces: Object.keys(require('node:os').networkInterfaces()),
        uid: process.getuid(),
      }));`;
    const probe = Bun.spawn(guestSandboxArgs(`iyen-guest-test-${randomUUID()}`, script), {
      stdin: "ignore", stdout: "pipe", stderr: "inherit", env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", [key]: "test-only" },
    });
    expect(await new Response(probe.stdout).json()).toEqual({ hasCredential: false, hasPrivateFile: false, hasDockerSocket: false, interfaces: ["lo"], uid: 65534 });
    expect(await probe.exited).toBe(0);
    expect(await isolatedTextStats("two words")).toBe("Text statistics: 2 words; 9 characters.");
    expect(await isolatedTextStats("x".repeat(16_385))).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
