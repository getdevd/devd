import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const CONFIG = {
  claude_model: "claude-opus-5-5",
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
  machines: {
    hq: { slots: 4 },
    w1: { slots: 1, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
  },
};
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const CRITERIA = "## Acceptance criteria\n\nC1 | kind: unit | assert: it works";

/** Runs the real tick once in a temp devd home with an idle TL and one worker with a free slot. */
async function tick(cards: readonly [string, string][]) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "tl-p",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "tl-p",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  store.setIdleSince("tl-p", NOW - 120_000);
  store.close();
  const fake = new FakeTracker(STATES);
  cards.forEach(([id, body], i) => {
    fake.put(id, "Todo", id, body, { rank: i + 1 });
  });
  const { factory } = fakeFactory({ c: fake });
  const told: string[] = [];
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
    runner: () => new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" })),
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        tell: async (argv: readonly string[]) => {
          told.push(argv[2] ?? "");
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        hostLoad: () => ({ load1: 0, cores: 8 }),
        hostDisk: () => ({ percent: 10, availableBytes: 500 * 2 ** 30 }),
      },
    },
  };
  const code = await main(["tick"], deps);
  const after = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!after.ok) throw new Error(after.error.kind);
  // The refusal blockers of the admission step name a card too; this test reads the grooming notice.
  const stored = after.value
    .messagesOf(["tl:p"])
    .filter((m) => !m.text.startsWith("blocker "))
    .map((m) => m.text);
  after.value.close();
  return { code, notices: [...told, ...stored] };
}

describe("the grooming notice skips parent cards", () => {
  test("the real tick names only the groomable card, never a Parent card line", async () => {
    const r = await tick([
      ["A-1", "Parent card: its sub-issues carry the work."],
      ["A-2", "## Goal\n\nText.\nParent card, no criteria."],
      ["A-3", CRITERIA],
    ]);
    expect(r.code).toBe(0);
    const text = r.notices.join("\n");
    expect(text).toContain("A-3");
    expect(text).not.toContain("A-1");
    expect(text).not.toContain("A-2");
  });

  test("a card with an empty body is still named", async () => {
    const r = await tick([["A-1", ""]]);
    expect(r.code).toBe(0);
    expect(r.notices.join("\n")).toContain("A-1");
  });
});
