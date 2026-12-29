/** A real tick leaves the 6 h no-Engineer notice off cards that wait on a person by design. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { FakeTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const CONFIG = {
  claude_model: "claude-opus-5-5",
  machines: { hq: { slots: 4 } },
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/repo/p", connection: "c" } },
};

test("only the card with no waiting record gets the 6 h notice", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const clock = new FakeClock(NOW);
  const tracker = new FakeTracker(STATES);
  for (const id of ["A-1", "A-2", "A-3"]) tracker.put(id, "In Progress", id, "", { project: "p" });
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  db((s) => {
    const { blocker } = s.openBlocker({
      card: "A-1",
      project: "p",
      cause: "c",
      detail: "d",
      remedy_kind: "none",
      remedy: "",
      recheck: '{"kind":"holder-answer"}',
    });
    s.moveBlocker(blocker.id, blocker.seq, "open", "em", "test");
    addOwnerNeed(s, {
      card: "A-2",
      what: "a key",
      env: null,
      machine: "hq",
      project: "p",
      by: "eng:A-2",
    });
  });
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const { factory } = fakeFactory({ c: tracker });
  const deps: CliDeps = {
    clock,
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
    runner: () => runner,
    transport: new FakeTransport([]),
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
    },
  };
  expect(await main(["tick"], deps)).toBe(0);
  clock.advance(6 * HOUR);
  expect(await main(["tick"], deps)).toBe(0);
  const seen = db((s) => ({
    flags: s.eventsOfKind("tick.flag").map((e) => String(e.data.card)),
    texts: s.eventsOfKind("tick.flag").map((e) => String(e.data.text)),
  }));
  // The run output (kept in /tmp/idle-notice-held-real-run.txt) records which cards got a notice.
  console.log(JSON.stringify(seen, null, 2));
  expect(seen.flags).toEqual(["A-3"]);
  expect(seen.texts[0]).toContain("no Engineer and no landing for 6 h");
});
