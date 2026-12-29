import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { FinishCtx } from "../../../src/tick/done.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { openKeyFileConnection } from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { SequencedTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const POLL_KEY = "sentinel-poll-key";
const FILE_KEY = "sentinel-file-key";
const TEXT = "What: a. Why: b. How: c. Next: d.";
const CONNECTIONS_TYPED: Config["connections"] = {
  c: {
    kind: "linear",
    workspace: "w",
    team: "A",
    api_key_env: "DEVD_TEST_LINEAR_KEY",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  },
};
const CONNECTIONS = CONNECTIONS_TYPED;
const PROJECTS = { p: { repo: "/r", connection: "c" } };
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-done", name: "Done", type: "completed" },
];

function setup(
  config: Record<string, unknown>,
  pollEnv: string | null,
  role: string | undefined = undefined,
) {
  const home = tempDir();
  const dir = join(home, ".devd");
  mkdirSync(dir);
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ connections: CONNECTIONS, projects: PROJECTS, ...config }),
  );
  if (pollEnv !== null) writeFileSync(join(dir, "poll.env"), pollEnv);
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "Done");
  const { factory, built } = fakeFactory({ c: fake });
  const land = () => {
    const opened = Store.open(join(dir, "devd.db"), new FakeClock(1_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.appendEvent("card.landed", { card: "w_A-1", connection: "c" });
    opened.value.close();
  };
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, ...(role === undefined ? {} : { DEVD_ROLE: role }) },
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
        throw new Error("no runner");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      transport: new SequencedTransport([]),
    };
    return { code: await main(argv, deps), out, err };
  }
  return { home, dir, fake, built, land, cli };
}

describe("devd card comment --closeout key order", () => {
  test("with no linear.key_file it reads the key from the poll env file", async () => {
    const w = setup({}, `DEVD_TEST_LINEAR_KEY=${POLL_KEY}\n`);
    w.land();
    const res = await w.cli(["card", "comment", "A-1", TEXT, "--closeout"]);
    expect(res.code).toBe(0);
    expect(w.built.map((b) => b.apiKey)).toEqual([POLL_KEY]);
    expect(w.fake.comments).toEqual([{ id: "A-1", body: TEXT }]);
    expect(res.out + res.err).not.toContain(POLL_KEY);
  });

  test("linear.key_file wins over a poll env file with another key", () => {
    const config: Config = {
      connections: CONNECTIONS_TYPED,
      projects: PROJECTS,
      linear: { key_file: "/keys/linear.key" },
    };
    const reads: string[] = [];
    const readFile = (path: string) => {
      reads.push(path);
      return path === "/keys/linear.key" ? `${FILE_KEY}\n` : `DEVD_TEST_LINEAR_KEY=${POLL_KEY}\n`;
    };
    const { factory, built } = fakeFactory({ c: new FakeTracker(STATES) });
    const open = openKeyFileConnection(config, "p", "/home/.devd", factory, readFile);
    expect(open.ok).toBe(true);
    expect(built.map((b) => b.apiKey)).toEqual([FILE_KEY]);
    expect(reads).toEqual(["/keys/linear.key"]);
  });

  test("with neither source it names both and prints no key", async () => {
    const w = setup({}, "OTHER_VAR=sentinel-other\n");
    w.land();
    const res = await w.cli(["card", "comment", "A-1", TEXT, "--closeout"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("linear.key_file");
    expect(res.err).toContain("poll.env");
    expect(res.err).not.toContain("sentinel-other");
    expect(w.built).toEqual([]);
    expect(w.fake.calls).toEqual([]);
  });

  test("without --closeout a TL still posts with the poll env key, as before", async () => {
    const w = setup({}, `DEVD_TEST_LINEAR_KEY=${POLL_KEY}\n`, "tl");
    const res = await w.cli(["card", "comment", "A-1", "a note"]);
    expect(res.code).toBe(0);
    expect(w.built.map((b) => b.apiKey)).toEqual([POLL_KEY]);
    expect(w.fake.comments).toEqual([{ id: "A-1", body: "a note" }]);
    expect(w.fake.calls.map((c) => c.op)).toEqual(["comment"]);
    // The database may leave its -wal and -shm files while the store is open; only the key files matter. The log is there: every store open logs a line.
    expect(
      readdirSync(w.dir)
        .filter((f) => !/\.db-(shm|wal)$/.test(f))
        .sort(),
    ).toEqual(["config.json", "devd.db", "devd.log", "poll.env"].sort());
  });
});

describe("finishLanded key order", () => {
  test("with no linear.key_file the tick closeout uses the poll env key", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".devd"));
    writeFileSync(join(dir, ".devd", "poll.env"), `DEVD_TEST_LINEAR_KEY=${POLL_KEY}\n`);
    const config: Config = {
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_LINEAR_KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/r", connection: "c" } },
    };
    const clock = new FakeClock(1_800_000_000_000);
    const opened = Store.open(join(dir, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const fake = new FakeTracker(STATES);
    fake.put("A-1", "Done");
    const { factory, built } = fakeFactory({ c: fake });
    store.appendEvent("card.landed", { card: "w_A-1", connection: "c" });
    store.recordLanding(CardId.parse("w_A-1"), "a".repeat(40));
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("w_A-1"),
        commit_sha: "a".repeat(40),
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
    const mod = await import("../../../src/tick/done.ts").catch(() => null);
    expect(mod?.finishLanded).toBeDefined();
    const ctx: FinishCtx = {
      config,
      env: { HOME: dir },
      tracker: factory,
      store,
      failed: false,
      tally: newTally(),
    };
    await mod?.finishLanded(ctx, clock, "p");
    expect(built.map((b) => b.apiKey)).toEqual([POLL_KEY]);
    expect(fake.comments).toHaveLength(1);
    expect(store.eventsOfKind("tick.error")).toEqual([]);
  });
});
