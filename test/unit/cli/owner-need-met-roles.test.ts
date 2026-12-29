import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

describe("devd owner-need met roles", () => {
  test("a session is refused and the need stays unmet", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ connections: {}, projects: {} }),
    );
    const clock = new FakeClock(1_800_000_000_000);
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error("store");
    opened.value.addGapResource("", "decision", "r");
    opened.value.insertSession({
      session_id: "em1",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: "em1",
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
    });
    opened.value.close();
    const { factory } = fakeFactory({ one: new FakeTracker([]) });
    const run = async (argv: string[], env: Record<string, string>) => {
      let out = "";
      let err = "";
      const deps: CliDeps = {
        clock,
        env: { HOME: home, ...env },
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
    };
    expect(
      (await run(["owner-need", "add", "A-1", "x", "--kind", "decision", "--resource", "r"], {}))
        .code,
    ).toBe(0);
    const met = await run(["owner-need", "met", "1"], {
      DEVD_SESSION_ID: "em1",
      DEVD_SESSION_SECRET: "s",
    });
    expect(met.code).not.toBe(0);
    expect((await run(["owner-need", "list", "--all"], {})).out).toContain("A-1");
  });
});
