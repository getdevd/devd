import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TEXT = "The TL owns card edits.";

/** Runs the SessionStart hook as `env` over a decisions.md that holds TEXT. */
async function startAs(env: Record<string, string>) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "decisions.md"), TEXT);
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, ...env },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: fakeFactory({}).factory,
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
    readStdin: async () => JSON.stringify({ hook_event_name: "SessionStart", source: "startup" }),
  };
  const code = await main(["hook", "SessionStart"], deps);
  return { code, out, err };
}

describe("the decisions hook by role rank", () => {
  test("an EM and a TL session get the decisions", async () => {
    for (const role of ["em", "tl"]) {
      const r = await startAs({
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: "s1",
        DEVD_ROLE: role,
      });
      expect(r.code).toBe(0);
      expect(r.out).toContain("The TL owns card edits.");
      expect(r.err).toBe("");
    }
  });

  test("the owner, a groomer, an unknown role and an unknown session id get nothing", async () => {
    for (const env of [
      { DEVD_ROLE: "em" },
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1", DEVD_ROLE: "groomer" },
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1", DEVD_ROLE: "bogus" },
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" },
    ]) {
      expect(await startAs(env)).toEqual({ code: 0, out: "", err: "" });
    }
  });
});
