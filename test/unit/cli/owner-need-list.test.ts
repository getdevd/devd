import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const seeded = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!seeded.ok) throw new Error("store");
  seeded.value.addGapResource("", "decision", "r");
  seeded.value.close();
  const { factory } = fakeFactory({ one: new FakeTracker([]) });
  async function cli(argv: readonly string[], extra: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...extra },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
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
    return { code: await main(argv, deps), out, err };
  }
  return { cli, clock };
}

describe("devd owner-need", () => {
  test("list shows only unmet needs, oldest first, with card, age and machine", async () => {
    const { cli, clock } = setup();
    const a = await cli([
      "owner-need",
      "add",
      "A-1",
      "the staging key",
      "--env",
      "STAGING_KEY",
      "--kind",
      "decision",
      "--resource",
      "r",
    ]);
    expect(a.code).toBe(0);
    expect(a.out).toBe("owner need 1 recorded for A-1: the staging key\n");
    clock.advance(2 * HOUR);
    expect(
      (
        await cli([
          "owner-need",
          "add",
          "A-2",
          "a Mac run",
          "--machine",
          "mac",
          "--kind",
          "decision",
          "--resource",
          "r",
        ])
      ).code,
    ).toBe(0);
    clock.advance(HOUR);
    expect(
      (
        await cli([
          "owner-need",
          "add",
          "A-3",
          "a spend yes",
          "--kind",
          "decision",
          "--resource",
          "r",
        ])
      ).code,
    ).toBe(0);
    clock.advance(HOUR);
    const met = await cli(["owner-need", "met", "3"]);
    // Each need writes its blocker event too, so the ids of the needs are 1, 3 and 5.
    expect(met.code).toBe(0);

    const list = await cli(["owner-need", "list", "--all"]);
    expect(list.code).toBe(0);
    expect(list.out).toBe(
      [
        "ID\tCARD\tAGE\tMACHINE\tNEED",
        "1\tA-1\t4h 0m\thq\tthe staging key [env STAGING_KEY]",
        "5\tA-3\t1h 0m\thq\ta spend yes",
        "",
      ].join("\n"),
    );
  });

  test("met refuses an unknown or already met need and a session caller", async () => {
    const { cli } = setup();
    await cli(["owner-need", "add", "A-1", "a key", "--kind", "decision", "--resource", "r"]);
    expect((await cli(["owner-need", "met", "9"])).code).not.toBe(0);
    expect((await cli(["owner-need", "met", "1"])).code).toBe(0);
    const again = await cli(["owner-need", "met", "1"]);
    expect(again.code).not.toBe(0);
    expect(again.err).toContain("no unmet need 1");
    expect((await cli(["owner-need", "list", "--all"])).out).toBe("no unmet owner needs\n");
  });

  test("add and met refuse a caller that names a session it cannot prove", async () => {
    const { cli } = setup();
    const forged = { DEVD_SESSION_ID: "no-such-session", DEVD_SESSION_SECRET: "x" };
    const add = await cli(
      ["owner-need", "add", "A-1", "a key", "--kind", "decision", "--resource", "r"],
      forged,
    );
    expect(add.code).not.toBe(0);
    expect(add.err).toContain("refused");
    await cli(["owner-need", "add", "A-1", "a key", "--kind", "decision", "--resource", "r"]);
    const met = await cli(["owner-need", "met", "1"], forged);
    expect(met.code).not.toBe(0);
    expect((await cli(["owner-need", "list", "--all"])).out).toContain("A-1");
  });
});
