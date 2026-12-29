/** `devd verify` opens its store with the hooks: on a worker the HQ-owned tables refuse a write. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { storeHooksOf } from "../../../src/cli/ledger-of.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

function depsOf(env: Record<string, string>, config: object): CliDeps {
  const home = tempDir("verify-store-guard-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  return {
    clock: new FakeClock(1_000),
    env: { HOME: home, ...env },
    cwd: markCheckout(home),
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
  };
}

const HQ = { hq: { host: "hq.example", user: "devd", key: "/keys/hq" } };

test("a worker command guards base_red", () => {
  const deps = depsOf({ DEVD_SESSION_ID: "eng-A-1", DEVD_SESSION_SECRET: "s" }, HQ);
  expect(storeHooksOf(deps).hqOwned).toContain("base_red");
});

test("HQ guards nothing", () => {
  expect(storeHooksOf(depsOf({}, {}))).toEqual({});
});
