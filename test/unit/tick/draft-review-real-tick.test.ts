import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { messagesOfKind } from "../../helpers/alarm-messages.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { GROOMED } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const M1 = { projectId: "pr", milestone: "M1", milestoneOrder: 1 };

test("the real tick names the Urgent draft to review and the CLI lists the order", async () => {
  // The store path is `$HOME/.devd/devd.db`, so a temporary HOME keeps the run local.
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: {
        hq: { slots: 4 },
        w1: { slots: 6, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
      },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/r", connection: "c" } },
    }),
  );
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "tl-1",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  store.setIdleSince("tl-1", NOW - 120_000);
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "Backlog", "urgent draft", GROOMED, { ...M1, priority: 1 });
  fake.put("A-2", "Backlog", "medium draft", GROOMED, { ...M1, priority: 3 });
  fake.put("A-3", "Backlog", "parked urgent draft", GROOMED, { ...M1, priority: 1 });
  fake.put("A-4", "Todo", "medium todo", "", { ...M1, priority: 3 });
  store.addSpecReview({
    card_id: "A-4",
    round: 1,
    verdict: "PASS",
    reply: "",
    draft_sha256: "x",
    draft: null,
  });
  seedSpecState(store, "A-4", "PASS");
  recordPark(store, { card: "A-3", project: "p", reason: "wait", by: "tl", until: null });
  store.close();
  const { factory } = fakeFactory({ c: fake });
  const told: string[] = [];
  const spawned: string[] = [];
  const out: string[] = [];
  const runner = new StubRunner();
  const reply = { exitCode: 0, stdout: "", stderr: "" };
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: (t) => out.push(t),
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        raiseCap: async () => reply,
        spawn: async (argv: readonly string[]) => {
          spawned.push(argv.join(" "));
          return reply;
        },
        worker: {
          live: async () =>
            ok({
              result: "ok",
              sessions: [],
              foreign: [],
              load1: 0,
              cores: 4,
              box: { n: 0, cap: 1 },
            }),
          stopUnit: async () => {
            throw new Error("no worker");
          },
        },
        tell: async (argv: readonly string[]) => {
          told.push(argv.join(" "));
          return reply;
        },
      },
    },
  };

  expect(await main(["card", "list", "--backlog", "--json"], deps)).toBe(0);
  const listed = z.array(z.object({ id: z.string() })).parse(JSON.parse(out.join("")));
  expect(listed.map((c) => c.id)).toEqual(["A-1", "A-3", "A-2"]);

  await main(["tick"], deps);
  // The ready-low message is stored by the alarm, not told: read it from the store.
  const after = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!after.ok) throw new Error(after.error.kind);
  const alarms = messagesOfKind(after.value, "ready-low", "tl:p").map((m) => m.text);
  after.value.close();
  const text = [...told, ...alarms].join("\n");
  expect(text).toContain("A-1");
  expect(text).not.toContain("A-3");
  expect(text).not.toContain("A-4");
  expect(spawned).toEqual([]);
  expect(runner.detached).toEqual([]);
  expect(text).toContain("A-1 needs grooming");
  expect(text).toContain("Groom in this order: A-1, A-2");
});
