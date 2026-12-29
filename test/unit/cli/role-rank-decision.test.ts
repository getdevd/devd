import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REFUSED = "devd decision: only the owner or an EM session may change decisions.md\n";
const BEFORE = "- Keep. (decision d-aaaaaaaa, added 2026-10-01)\n";

/** Runs `devd decision add` as `env` over a decisions.md that holds BEFORE. */
async function addAs(env: Record<string, string>) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const path = join(home, ".devd", "decisions.md");
  writeFileSync(path, BEFORE);
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(Date.parse("2026-10-20T09:00:00Z")),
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
    readStdin: async () => "",
  };
  const code = await main(["decision", "add", "New rule."], deps);
  return { code, out, err, file: readFileSync(path, "utf8") };
}

describe("devd decision by role rank", () => {
  test("the owner and an EM session add a decision", async () => {
    for (const env of [
      {},
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1", DEVD_ROLE: "em" },
    ]) {
      const r = await addAs(env);
      expect(r.code).toBe(0);
      expect(r.file).toBe(`${BEFORE}- New rule. (decision d-3d460279, added 2026-10-20)\n`);
    }
  });

  test("a TL, an Engineer, a groomer, an unknown role and an unknown session id are refused and change nothing", async () => {
    const sid = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" };
    for (const env of [
      { ...sid, DEVD_ROLE: "tl" },
      { ...sid, DEVD_ROLE: "engineer" },
      { ...sid, DEVD_ROLE: "groomer" },
      { ...sid, DEVD_ROLE: "bogus" },
      sid,
    ]) {
      const r = await addAs(env);
      expect(r).toEqual({ code: 1, out: "", err: REFUSED, file: BEFORE });
    }
  });
});
