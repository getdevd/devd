import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runRecorded } from "../../../src/cli/command-record.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SESSION = "00000000-0000-4000-8000-000000000001";

function setup(env: Record<string, string>): { deps: CliDeps; home: string } {
  const home = tempDir("verify-result-");
  writeFileSync(join(home, "config.json"), JSON.stringify({ projects: { p: { repo: "/r/o/p" } } }));
  const never = (what: string) => () => {
    throw new Error(`the test never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { DEVD_HOME: home, DEVD_CARD: "A-1", ...env },
    cwd: home,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: never("verify results"),
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    verifyCard: async () => ({ result: null, error: null }),
  };
  return { deps, home };
}

function results(home: string): { kind: string; key: unknown }[] {
  const opened = Store.open(join(home, "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  try {
    return [
      ...opened.value.eventsOfKind("command.ok"),
      ...opened.value.eventsOfKind("command.failed"),
    ].map((e) => ({ kind: e.kind, key: e.data.key }));
  } finally {
    opened.value.close();
  }
}

const ARGS = ["--full", "--card", "A-1"];

test("the inner run of a detached verify that is refused writes one command.failed", async () => {
  const { deps, home } = setup({ DEVD_HANDOFF_SESSION_ID: SESSION });
  const exit = await runRecorded("verify", ARGS, deps, (d) => {
    d.err("devd verify: A-1: hq-failed: HQ did not answer\n");
    return 1;
  });
  expect(exit).toBe(1);
  expect(results(home)).toEqual([{ kind: "command.failed", key: "A-1|verify" }]);
});

test("the inner run of a detached verify that passes writes one command.ok", async () => {
  const { deps, home } = setup({ DEVD_HANDOFF_SESSION_ID: SESSION });
  await runRecorded("verify", ARGS, deps, () => 0);
  expect(results(home)).toEqual([{ kind: "command.ok", key: "A-1|verify" }]);
});

test("the outer call that handed the verify to a unit writes nothing itself", async () => {
  const { deps, home } = setup({ DEVD_SESSION_ID: SESSION });
  await runRecorded("verify", ARGS, deps, (d) => {
    d.handedOff?.();
    return 1;
  });
  expect(results(home)).toEqual([]);
});

test("a verify that runs in the session itself writes one event", async () => {
  const { deps, home } = setup({ DEVD_SESSION_ID: SESSION });
  await runRecorded("verify", ["--card", "A-1"], deps, () => 1);
  expect(results(home)).toEqual([{ kind: "command.failed", key: "A-1|verify" }]);
});
