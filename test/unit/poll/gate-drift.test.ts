import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loads the module inside the test, so a base without it fails by assertion. */
async function drift() {
  const mod = await import("../../../src/poll/gate-drift.ts").catch(() => null);
  expect(mod?.runGateCheck).toBeDefined();
  if (mod === null) throw new Error("gate-drift.ts is missing");
  return mod;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = 100 * DAY;

const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-started", name: "In Progress", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
];
const connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "KEY",
  states: { ready: "Backlog", in_progress: "In Progress", in_review: "In Progress", done: "Done" },
};
const SLOWEST = [
  { file: "test/a.test.ts", seconds: 31.25 },
  { file: "test/b.test.ts", seconds: 20 },
];

function world(gate_check?: Record<string, unknown>) {
  const dir = tempDir();
  const dbPath = join(dir, "devd.db");
  const clock = new FakeClock(T0);
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const config = Config.parse({
    connections: { c: connection },
    projects: { p: { repo: "/r/o/p", connection: "c" }, q: { repo: "/r/o/q", connection: "c" } },
    gate_check: { ceiling_s: 300, ...gate_check },
  });
  let n = 0;
  const to = (t: number) => clock.advance(t - clock.now());
  /** One passing verify at time `t`, of a new card whose Engineer row is in `project`. */
  const verify = (
    t: number,
    gate: number | null,
    extra: {
      project?: string;
      outcome?: string;
      /** The project of an older Engineer row of the same card. */
      movedFrom?: string;
      slowest?: { file: string; seconds: number }[];
    } = {},
  ) => {
    const card = `MOX-${++n}`;
    if (extra.movedFrom !== undefined)
      store.insertSession({
        session_id: `o${n}`,
        name: `eng:${card}-old`,
        role: "engineer",
        card_id: card,
        project: extra.movedFrom,
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/w",
        status: "gone",
        started_at: 0,
      });
    store.insertSession({
      session_id: `s${n}`,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: extra.project ?? "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "gone",
      started_at: 1,
    });
    to(t);
    store.appendEvent("verify.attempt", {
      card,
      outcome: extra.outcome ?? "passed",
      gate_s: gate,
      slowest: extra.slowest ?? SLOWEST,
    });
  };
  const warnings: string[] = [];
  /** The production check; null when it wrote no `gate.checked` (the last check is young). */
  const stage = async (t: number): Promise<string[] | null> => {
    to(t);
    const { runGateCheck } = await drift();
    const before = store.eventsOfKind("gate.checked").length;
    await runGateCheck({
      store,
      clock,
      config,
      env: { KEY: "k" },
      tracker: factory,
      warn: (l) => warnings.push(l),
    });
    const checked = store.eventsOfKind("gate.checked");
    if (checked.length === before) return null;
    const filed = checked.at(-1)?.data.filed;
    return Array.isArray(filed) ? filed.map(String) : [];
  };
  const events = (kind: string) => store.eventsOfKind(kind).map((e) => e.data);
  const messages = () => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return db.query<{ n: number }, []>("SELECT count(*) AS n FROM messages").get()?.n ?? -1;
    } finally {
      db.close();
    }
  };
  const creates = () => fake.calls.filter((c) => c.op === "createCard");
  return { store, fake, warnings, verify, stage, events, messages, creates, dir };
}

describe("the daily gate-time check", () => {
  test("files one card when the now-median is above 90% of the ceiling", async () => {
    const w = world();
    for (const g of [260, 275, 280]) w.verify(T0 - 2 * HOUR, g);
    const newest = [{ file: "test/z.test.ts", seconds: 9.04 }, ...SLOWEST];
    w.verify(T0 - HOUR, 275, { slowest: newest });
    // medians: 260, 275, 275, 280 -> 275
    expect(await w.stage(T0)).toEqual(["FAKE-100"]);
    expect(w.creates()).toEqual([
      {
        op: "createCard",
        title: "Cut the test time: gate median 275.0 s (ceiling 300 s)",
        description: [
          "## Goal",
          "",
          "Bring the median gate time of project p to at most 270.0 s.",
          "",
          "Median now: 275.0 s over 4 verifies.",
          "Median 7 days ago: no data.",
          "",
          "Slowest files in the newest passing verify:",
          "* test/z.test.ts: 9.0 s",
          "* test/a.test.ts: 31.3 s",
          "* test/b.test.ts: 20.0 s",
        ].join("\n"),
        project: "p",
        milestone: null,
      },
    ]);
    expect(w.events("gate.checked")).toEqual([{ filed: ["FAKE-100"] }]);
    expect(w.events("gate.cut-filed")).toEqual([{ project: "p", card: "FAKE-100" }]);
    expect(w.messages()).toBe(0);
  });

  test("three events of 260, 275 and 280 give median 275 over 3 verifies", async () => {
    const w = world();
    for (const g of [260, 275, 280]) w.verify(T0 - HOUR, g);
    await w.stage(T0);
    const call = w.creates()[0];
    expect(call?.op === "createCard" && call.description).toContain(
      "Median now: 275.0 s over 3 verifies.",
    );
    expect(call?.op === "createCard" && call.description).toContain("to at most 270.0 s");
  });

  test("files on growth over the baseline, and files nothing otherwise", async () => {
    const seed = (now: number[], base: number[]) => {
      const w = world();
      for (const g of now) w.verify(T0 - HOUR, g);
      for (const g of base) w.verify(T0 - 6.5 * DAY, g);
      return w;
    };
    const grown = seed([265, 265, 265], [240, 240, 240]);
    expect(await grown.stage(T0)).toEqual(["FAKE-100"]);
    const call = grown.creates()[0];
    expect(call?.op === "createCard" && call.description).toContain("to at most 264.0 s");
    expect(call?.op === "createCard" && call.description).toContain(
      "Median 7 days ago: 240.0 s over 3 verifies.",
    );

    const cases = [
      seed([260, 260, 260], [240, 240, 240]),
      seed([260, 260, 260], [240, 240]),
      seed([290, 290], []),
    ];
    for (const w of cases) {
      expect(await w.stage(T0)).toEqual([]);
      expect(w.creates()).toEqual([]);
      expect(w.events("gate.checked")).toEqual([{ filed: [] }]);
      expect(w.messages()).toBe(0);
    }
  });

  test("runs once per interval and files no second card while the first is open", async () => {
    const w = world();
    for (const g of [280, 280, 280]) w.verify(T0 - HOUR, g);
    expect(await w.stage(T0)).toEqual(["FAKE-100"]);

    const calls = w.fake.calls.length;
    const checked = w.events("gate.checked").length;
    expect(await w.stage(T0 + HOUR)).toBeNull();
    expect(w.fake.calls.length).toBe(calls);
    expect(w.events("gate.checked").length).toBe(checked);

    await w.fake.setState(LinearId.parse("FAKE-100"), "s-started");
    for (let i = 0; i < 3; i++) w.verify(T0 + 24.5 * HOUR, 280);
    expect(await w.stage(T0 + 25 * HOUR)).toEqual([]);
    expect(w.events("gate.checked").at(-1)).toEqual({ filed: [] });

    await w.fake.setState(LinearId.parse("FAKE-100"), "s-done");
    for (let i = 0; i < 3; i++) w.verify(T0 + 49.5 * HOUR, 280);
    expect(await w.stage(T0 + 50 * HOUR)).toEqual(["FAKE-101"]);
    expect(w.events("gate.cut-filed")).toEqual([
      { project: "p", card: "FAKE-100" },
      { project: "p", card: "FAKE-101" },
    ]);
  });

  test("a check that stops after the card is created and before its record files no second card", async () => {
    const w = world();
    for (const g of [280, 280, 280]) w.verify(T0 - HOUR, g);
    const append = Store.prototype.appendEvent;
    const spy = spyOn(Store.prototype, "appendEvent").mockImplementation(function (
      this: Store,
      ...args: Parameters<typeof append>
    ) {
      if (args[0] !== "gate.cut-filed") return Reflect.apply(append, this, args);
      spy.mockRestore();
      throw new Error("stopped");
    });
    await expect(w.stage(T0)).rejects.toThrow("stopped");
    expect(w.fake.cards.size).toBe(1);
    expect(w.events("gate.cut-filed")).toHaveLength(0);
    // The next check has other verifies, so its own title would differ.
    for (let i = 0; i < 3; i++) w.verify(T0 + HOUR, 290);
    expect(await w.stage(T0 + 2 * HOUR)).toEqual(["FAKE-100"]);
    expect(w.creates()).toHaveLength(1);
    expect(w.events("gate.cut-filed")).toEqual([{ project: "p", card: "FAKE-100" }]);
  });

  test("a card that cannot be read files nothing and warns", async () => {
    const w = world();
    for (const g of [280, 280, 280]) w.verify(T0 - HOUR, g);
    await w.stage(T0);
    w.fake.cards.clear();
    for (let i = 0; i < 3; i++) w.verify(T0 + 25 * HOUR, 280);
    expect(await w.stage(T0 + 26 * HOUR)).toEqual([]);
    expect(w.warnings).toHaveLength(1);
    expect(w.creates()).toHaveLength(1);
  });

  test("settings from gate_check change the rule and the interval", async () => {
    await drift();
    const w = world({ ceiling_s: 200, alert_percent: 50, interval_hours: 2, min_verifies: 1 });
    w.verify(T0 - HOUR, 110);
    expect(await w.stage(T0)).toEqual(["FAKE-100"]);
    const call = w.creates()[0];
    expect(call?.op === "createCard" && call.title).toBe(
      "Cut the test time: gate median 110.0 s (ceiling 200 s)",
    );
    expect(await w.stage(T0 + HOUR)).toBeNull();
    expect(await w.stage(T0 + 3 * HOUR)).not.toBeNull();
    expect(w.events("gate.checked")).toHaveLength(2);
  });

  test("loadConfig refuses a bad gate_check", () => {
    for (const bad of [{ alert_percent: 0 }, { foo: 1 }]) {
      const dir = tempDir();
      const path = join(dir, "config.json");
      writeFileSync(path, JSON.stringify({ gate_check: bad }));
      expect(loadConfig(path).ok).toBe(false);
    }
  });

  test("counts only passing verifies with a gate time of cards of the project", async () => {
    const w = world();
    for (let i = 0; i < 3; i++) w.verify(T0 - HOUR, 290, { outcome: "failed" });
    for (let i = 0; i < 3; i++) w.verify(T0 - HOUR, null);
    for (let i = 0; i < 3; i++) w.verify(T0 - HOUR, 290, { project: "q" });
    expect(await w.stage(T0)).toEqual(["FAKE-100"]);
    expect(w.events("gate.cut-filed")).toEqual([{ project: "q", card: "FAKE-100" }]);
    const call = w.creates()[0];
    expect(call?.op === "createCard" && call.project).toBe("q");

    const moved = world();
    for (let i = 0; i < 3; i++) moved.verify(T0 - HOUR, 290, { project: "q", movedFrom: "p" });
    expect(await moved.stage(T0)).toEqual(["FAKE-100"]);
    expect(moved.events("gate.cut-filed")).toEqual([{ project: "q", card: "FAKE-100" }]);

    const only = world();
    for (let i = 0; i < 3; i++) only.verify(T0 - HOUR, 290, { outcome: "failed" });
    for (let i = 0; i < 3; i++) only.verify(T0 - HOUR, null);
    expect(await only.stage(T0)).toEqual([]);
    expect(only.creates()).toEqual([]);
  });

  test("devd poll on HQ runs the check once a day and writes gate.checked", async () => {
    const poll = pollWorld({});
    await poll.run(T0);
    await poll.run(T0 + HOUR);
    expect(poll.checked()).toEqual([{ filed: [] }]);
    await poll.run(T0 + 25 * HOUR);
    expect(poll.checked()).toHaveLength(2);
  });

  test("devd poll on a worker reads and writes no gate event", async () => {
    const reads = spyOn(Store.prototype, "eventsOfKind");
    const writes = spyOn(Store.prototype, "appendEvent");
    try {
      const poll = pollWorld({ hq: { host: "hq.tail.net", user: "dev", key: "/keys/id" } });
      await poll.run(T0);
      const gate = (kind: string) => kind.startsWith("gate.") || kind === "verify.attempt";
      expect(reads.mock.calls.flat().filter(gate)).toEqual([]);
      expect(writes.mock.calls.map((c) => c[0]).filter(gate)).toEqual([]);
    } finally {
      reads.mockRestore();
      writes.mockRestore();
    }
  });
});

/** A `devd poll` over a config with no project, so only the gate stage has work. */
function pollWorld(config: Record<string, unknown>) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const run = async (now: number) => {
    const deps: CliDeps = {
      clock: new FakeClock(now),
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: (c) => (c === "claude" ? "/bin/claude" : null),
      probe: fakeProbe(),
      tracker: () => {
        throw new Error("an empty poll opens no tracker");
      },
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
    await main(["poll"], deps);
  };
  const checked = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(T0));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return s.value.eventsOfKind("gate.checked").map((e) => e.data);
    } finally {
      s.value.close();
    }
  };
  return { run, checked };
}
