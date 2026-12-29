import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { type VerifyOutcome, VerifyResult } from "../../../src/verify/verify.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const RESULT = VerifyResult.parse({
  card_id: "A-1",
  base_commit: "b".repeat(40),
  head_commit: "a".repeat(40),
  tree_id: "c".repeat(40),
  passed: true,
  error_code: null,
  detail: null,
  class: "no_behaviour",
  reason: "a docs change",
  fix_check: null,
  base_outcomes: null,
  head_outcomes: null,
  attempt: 1,
  duration_ms: 10,
  verified_at: 500,
});

const HQ_TARGET = { host: "hq.example", user: "devd", key: "/keys/hq" };

/** Runs `devd verify --card A-1`; the lines in the order they were written. */
async function run(opts: {
  worker: boolean;
  env?: Record<string, string>;
}): Promise<{ lines: string[]; code: number }> {
  const home = tempDir("verify-local-notice-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify(opts.worker ? { hq: HQ_TARGET } : {}),
  );
  const lines: string[] = [];
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, ...opts.env },
    cwd: markCheckout(home),
    out: (t) => lines.push(`out:${t}`),
    err: (t) => lines.push(`err:${t}`),
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    // The real verify records its attempt through the event sink; HQ is unreachable here.
    verifyCard: async (_input, vdeps): Promise<VerifyOutcome> => {
      await vdeps.events?.append("verify.attempt", { card: "A-1" });
      return { result: RESULT, error: null };
    },
    transport: { exec: async () => err({ kind: "timeout", timeoutMs: 1 }) },
  };
  const code = await main(["verify", "--card", "A-1"], deps);
  return { lines, code };
}

const notice = (lines: string[]) => lines.filter((l) => l.includes("stored only on"));

test("a worker whose HQ call fails prints one notice, after the result", async () => {
  const { lines, code } = await run({ worker: true });
  const found = notice(lines);
  expect(found).toHaveLength(1);
  expect(found[0]?.startsWith("err:")).toBe(true);
  expect(found[0]).toContain(hostname());
  expect(found[0]).toContain("HQ");
  expect(lines.at(-1)).toBe(found[0]);
  expect(lines.some((l) => l.startsWith("out:"))).toBe(true);
  expect(code).toBe(0);
});

test("HQ itself prints no notice", async () => {
  const { lines } = await run({ worker: false });
  expect(notice(lines)).toHaveLength(0);
});
