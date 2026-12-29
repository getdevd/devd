import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A worker home with a config and a credentials file. */
function workerHome(envFile: string | null): string {
  const h = tempDir("worker-credential-check-");
  mkdirSync(join(h, ".devd"));
  writeFileSync(
    join(h, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5" }),
  );
  if (envFile !== null) writeFileSync(join(h, ".devd", "engineer.env"), envFile);
  return h;
}

/** Runs `devd worker credential-check` with one request on stdin, as HQ's channel does. */
async function ask(home: string, request: object) {
  const out: string[] = [];
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(10_000_000),
    env: { HOME: home },
    cwd: home,
    out: (t) => out.push(t),
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => JSON.stringify(request),
  };
  const code = await main(["worker", "credential-check"], deps);
  return { code, out: out.join(""), reply: JSON.parse(out.join("") || "{}") };
}

describe("devd worker credential-check", () => {
  test("says whether the variable is set and never prints its value", async () => {
    const h = workerHome("# note\nexport STAGING_KEY=sk-secret-value\nEMPTY=\n");
    const set = await ask(h, { name: "STAGING_KEY" });
    expect(set.code).toBe(0);
    expect(set.reply).toEqual({ result: "ok", set: true });
    expect(set.out).not.toContain("sk-secret-value");
    expect((await ask(h, { name: "EMPTY" })).reply).toEqual({ result: "ok", set: false });
    expect((await ask(h, { name: "OTHER_KEY" })).reply).toEqual({ result: "ok", set: false });
  });

  test("answers not set when the machine has no credentials file", async () => {
    const h = workerHome(null);
    expect((await ask(h, { name: "STAGING_KEY" })).reply).toEqual({ result: "ok", set: false });
  });

  test("refuses a name that is not a variable name", async () => {
    const h = workerHome("A=1\n");
    expect((await ask(h, { name: "A; rm -rf /" })).code).not.toBe(0);
  });
});
