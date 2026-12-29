import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "123e4567-e89b-42d3-a456-426614174000";
const CHECK = join(import.meta.dir, "../../../scripts/e2e/hidden/hono-run.check.ts");

async function check(env: Record<string, string>) {
  const home = tempDir("hono-home-");
  const o = await exec({
    cmd: process.execPath,
    args: [CHECK],
    purpose: "hono hidden check test",
    // hygiene-allow real-deadline: kill limit for a short bun child.
    timeoutMs: 10_000,
    env: childEnv(home, env),
  });
  return { code: o.exitCode, out: o.stdout + o.stderr };
}

function work(body: string): string {
  const d = tempDir("hono-work-");
  mkdirSync(join(d, "src"));
  writeFileSync(join(d, "src", "run-app.ts"), body);
  return d;
}

const stub = (status: string, text: string) => `
export function createRunApp(id: string) {
  return {
    async request(path: string, init?: { method?: string }) {
      const ok = path === "/run" && (init?.method ?? "GET") === "GET";
      return ok ? new Response("run " + ${text}, { status: ${status} }) : new Response("no", { status: 404 });
    },
  };
}`;

describe("hono hidden check", () => {
  test("an empty work dir fails and a missing variable is named", async () => {
    expect((await check({ RUN_ID: ID, WORK_DIR: tempDir("hono-empty-") })).code).toBe(1);
    const noId = await check({ WORK_DIR: tempDir("hono-empty-") });
    expect(noId.code).toBe(1);
    expect(noId.out).toContain("RUN_ID");
    const noDir = await check({ RUN_ID: ID });
    expect(noDir.code).toBe(1);
    expect(noDir.out).toContain("WORK_DIR");
  }, 35_000);

  test("a correct stub passes and wrong copies fail", async () => {
    expect((await check({ RUN_ID: ID, WORK_DIR: work(stub("200", "id")) })).code).toBe(0);
    expect((await check({ RUN_ID: ID, WORK_DIR: work(stub("200", '"other"')) })).code).toBe(1);
    expect((await check({ RUN_ID: ID, WORK_DIR: work(stub("500", "id")) })).code).toBe(1);
  }, 35_000);
});
