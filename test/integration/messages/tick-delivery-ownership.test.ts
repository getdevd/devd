import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("a durable tell does not launch delivery before tick", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const clock = new FakeClock(5_000);
  const launches: number[] = [];
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: home,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: () => {
      throw new Error("unexpected tracker");
    },
    reviewer: () => {
      throw new Error("unexpected reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("unexpected runner");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("unexpected code host");
    },
    readStdin: async () => "",
    detachRecovery: (id) => launches.push(id),
  };
  expect(await main(["tell", "em", "queued while tick is offline"], deps)).toBe(0);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  try {
    expect(opened.value.unackedMessages().map((m) => m.text)).toEqual([
      "queued while tick is offline",
    ]);
    expect(launches).toEqual([]);
  } finally {
    opened.value.close();
  }
});
