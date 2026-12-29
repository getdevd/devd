import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { proofCommand } from "../../../src/cli/proof-record.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { childEnv } from "../../helpers/env.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const VALUE = "pw-1a2b3c4d5e6f";

test("the evidence of a proof holds the variable name where the session's secret value was", async () => {
  const home = tempDir();
  const devd = join(home, ".devd");
  mkdirSync(devd);
  const repo = join(home, "repo");
  mkdirSync(repo);
  writeFileSync(
    join(devd, "config.json"),
    JSON.stringify({
      claude_model: "m",
      projects: { p: { repo } },
    }),
  );
  const clock = new FakeClock(5_000);
  const deps: CliDeps = {
    env: childEnv(home, { SHOP_PW: VALUE, DEVD_VERIFIER_SECRET_NAMES: "SHOP_PW" }),
    cwd: repo,
    clock,
    out: () => {},
    err: () => {},
    exec: async () => {
      throw new Error("unexpected exec");
    },
    which: () => null,
    tracker: fakeFactory({}).factory,
    reviewer: () => {
      throw new Error("unexpected reviewer");
    },
    runner: () => new StubRunner(),
    codeHost: () => {
      throw new Error("unexpected code host");
    },
    git: () => async () => ok({ exitCode: 0, stdout: `${"c".repeat(40)}\n`, stderr: "" }),
    verifyResults: storedVerifyResults,
    readStdin: async () => "",
  };
  const code = await proofCommand(
    [
      "record",
      "--card",
      "A-1",
      "--criterion",
      "6",
      "--verdict",
      "PASS",
      "--evidence",
      `length 15; value ${VALUE}`,
      "--command",
      "cmd",
      "--output",
      "out",
    ],
    deps,
  );
  expect(code).toBe(0);
  const opened = Store.open(join(devd, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const proofs = JSON.stringify(opened.value.cardProofs("A-1"));
  expect(proofs).toContain("value SHOP_PW");
  expect(proofs).not.toContain(VALUE);
});
