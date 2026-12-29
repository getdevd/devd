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

const TEXT = "What: a. Why: b. How: c. Next: d.";
const CONFIG = {
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/r", connection: "c" } },
};

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const keyFile = join(home, "linear.key");
  writeFileSync(keyFile, "k\n");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ ...CONFIG, linear: { key_file: keyFile } }),
  );
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "Done");
  const { factory } = fakeFactory({ c: fake });
  const dbPath = join(home, ".devd", "devd.db");
  const store = <T>(body: (s: Store) => T): T => {
    const opened = Store.open(dbPath, new FakeClock(1_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return body(opened.value);
    } finally {
      opened.value.close();
    }
  };
  store((s) => s.appendEvent("card.landed", { card: "w_A-1", connection: "c" }));
  const cli = async (argv: readonly string[]) => {
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, K: "key" },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no runner");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
    };
    return main(argv, deps);
  };
  const kinds = () =>
    store((s) =>
      s
        .cardEvents("w_A-1")
        .map((e) => e.kind)
        .filter((k) => k.startsWith("card.closeout")),
    );
  return { fake, cli, kinds };
}

const CLOSEOUT = ["card", "comment", "A-1", TEXT, "--closeout", "--project", "p"];

describe("devd card comment --closeout records that it posted", () => {
  test("a posted closeout writes the claim, then the posted event, once", async () => {
    const w = setup();
    expect(await w.cli(CLOSEOUT)).toBe(0);
    expect(w.kinds()).toEqual(["card.closeout", "card.closeout-posted"]);
    expect(await w.cli(CLOSEOUT)).toBe(0);
    expect(w.kinds()).toEqual(["card.closeout", "card.closeout-posted"]);
    expect(w.fake.comments).toHaveLength(1);
  });

  test("a failed tracker call writes no posted event", async () => {
    const w = setup();
    w.fake.failOps.add("comment");
    expect(await w.cli(CLOSEOUT)).not.toBe(0);
    expect(w.kinds()).toEqual(["card.closeout", "card.closeout-failed"]);
  });
});
