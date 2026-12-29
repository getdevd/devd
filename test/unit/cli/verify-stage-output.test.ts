import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { type VerifyInput, type VerifyOutcome, VerifyResult } from "../../../src/verify/verify.ts";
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

let home: string;
let check: string;
let inputs: VerifyInput[];
let missing: string[];

beforeEach(() => {
  home = tempDir("verify-stage-output-");
  mkdirSync(join(home, ".devd"));
  check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  inputs = [];
  missing = [];
});

async function devd(args: readonly string[]) {
  let out = "";
  let err = "";
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: markCheckout(home),
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    verifyCard: async (input): Promise<VerifyOutcome> => {
      inputs.push(input);
      return { result: RESULT, error: null, missing };
    },
  };
  const code = await main(["verify", ...args], deps);
  return { code, out, err };
}

describe("devd verify output names the stage", () => {
  test("stage 1 says so and lists what is still missing before ship", async () => {
    missing = ["devd review", "devd verify --full"];
    const res = await devd(["--card", "A-1", "--check", check]);
    expect(res.code).toBe(0);
    expect(inputs[0]?.stage).toBe("static");
    expect(res.out).toContain("stage 1");
    expect(res.out).toContain("still missing before ship: devd review, devd verify --full");
  });

  test("stage 2 needs no check file, says so and reports nothing missing", async () => {
    const res = await devd(["--full", "--card", "A-1"]);
    expect(res.code).toBe(0);
    expect(inputs[0]?.stage).toBe("full");
    expect(inputs[0]?.checkPath).toBeUndefined();
    expect(res.out).toContain("stage 2");
    expect(res.out).toContain("nothing is missing before ship");
  });

  test("stage 2 without a card is a usage error", async () => {
    const res = await devd(["--full"]);
    expect(res.code).toBe(2);
    expect(inputs).toEqual([]);
  });
});
