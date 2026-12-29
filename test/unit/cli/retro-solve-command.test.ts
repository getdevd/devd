import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { EXIT_FAIL, EXIT_OK } from "../../../src/cli/deps.ts";
import { retroSolveCommand } from "../../../src/cli/retro-solve.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { claimPeriod } from "../../../src/poll/retro-solve-claim.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PERIOD = "2026-12-10";

/** A home with the retro on, one queued period and a claim of a live poll on it. */
function rig(env: Record<string, string> = {}) {
  const home = tempDir();
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({ retro: { enabled: true } }));
  const clock = new FakeClock(Date.UTC(2026, 11, 10, 12));
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.appendEvent("retro.solve-queued", { period: PERIOD });
  const held = claimPeriod(opened.value, PERIOD, { pid: 4242, started: null }, () => false);
  if (!held.ok) throw new Error(held.why);
  opened.value.close();
  let out = "";
  let err = "";
  const { factory } = fakeFactory({});
  const deps: CliDeps = {
    clock,
    env: { HOME: home, DEVD_HOME: home, ...env },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    probe: fakeProbe(),
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () => "",
  };
  let built = 0;
  const run = () =>
    retroSolveCommand(
      ["solve", "--once"],
      deps,
      () => true,
      async () => {
        built += 1;
        return "no models in this test";
      },
    );
  return { run, text: () => ({ out, err }), built: () => built, token: held.token };
}

describe("devd retro solve --once", () => {
  test("a period that a live poll claim holds is not started a second time", async () => {
    const r = rig();
    expect(await r.run()).toBe(EXIT_OK);
    expect(r.text().out).toContain("no queued period is free");
    expect(r.built()).toBe(0);
  });

  test("a child whose token is not the claim's stops before any model call", async () => {
    const r = rig({ DEVD_RETRO_SOLVE_PERIOD: PERIOD, DEVD_RETRO_SOLVE_TOKEN: "not-the-token" });
    expect(await r.run()).toBe(EXIT_FAIL);
    expect(r.text().err).toContain("is not this process's");
    expect(r.built()).toBe(0);
  });
});
