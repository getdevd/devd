import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as pollModule from "../../../src/poll/poll.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { cleanOutsideRead, routedTransport } from "../../helpers/fake-worker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];
const connection = (env: string): Connection => ({
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: env,
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});
const tracker = () => new FakeTracker(STATES);

const oneProject = {
  connections: { c1: connection("KEY_C1") },
  projects: { p1: { repo: "/r/o/one", connection: "c1" } },
} satisfies Config;

function setup(cfg: Config = oneProject, fakes: Record<string, FakeTracker> = { c1: tracker() }) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(cfg));
  const { factory } = fakeFactory(fakes);
  const env: Record<string, string | undefined> = {
    HOME: home,
    KEY_C1: "key-1",
    KEY_C2: "key-2",
    KEY_C3: "key-3",
  };
  const dbPath = join(home, ".devd", "devd.db");
  const time = { now: 1_000 };
  async function cli(argv: readonly string[], extra: Partial<CliDeps> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(time.now),
      env,
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: (c) => (c === "claude" ? "/bin/claude" : null),
      probe: fakeProbe(),
      tracker: factory,
      reviewer: () => {
        throw new Error("a poll never reaches a reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("a poll never starts a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("a poll never ships");
      },
      readStdin: async () => "",
      ...extra,
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  function withStore<T>(body: (s: Store) => T): T {
    const s = Store.open(dbPath, new FakeClock(2_000));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  }
  async function withStoreAsync<T>(body: (s: Store) => Promise<T>): Promise<T> {
    const s = Store.open(dbPath, new FakeClock(2_000));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return await body(s.value);
    } finally {
      s.value.close();
    }
  }
  // No owner transport: the EM already reads the owner address, so a poll adds no backlog row.
  withStore((s) => s.appendEvent("owner.push-start", { message: 0, via: "em" }));
  const texts = (addr: string) => withStore((s) => s.messagesOf([addr]).map((m) => m.text));
  return { env, factory, cli, time, withStore, withStoreAsync, texts, dbPath, home };
}

const twoProjects = {
  connections: { c1: connection("KEY_C1"), c2: connection("KEY_C2") },
  projects: {
    p1: { repo: "/r/o/one", connection: "c1" },
    p2: { repo: "/r/o/two", connection: "c2" },
  },
} satisfies Config;
const DAY = 24 * 60 * 60 * 1000;

const tell = (id: string, title: string) =>
  `card ${id} is ready: ${title} (https://example.test/${id})`;

describe("devd poll", () => {
  test("failed manager notification keeps the committed reminder", async () => {
    const s = setup({ ...oneProject, claude_model: "test-model" });
    s.withStore((st) => {
      const id = st.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tl:p1",
        to: "em",
        text: "private finding",
      });
      st.appendEvent("spec.cap-noticed", { card: "A-7", message: id, to: "em" });
      st.insertSession({
        session_id: "em1",
        name: "em",
        role: "em",
        card_id: null,
        project: null,
        machine: "hq",
        runtime: "claude",
        handle: "em1",
        cwd: s.home,
        status: "running",
        started_at: 1,
      });
      st.setIdleSince("em1", 1000);
    });
    s.time.now = 602_000;
    let attempts = 0;
    await s.cli(["poll"], {
      runner: () => {
        attempts++;
        throw new Error("synthetic runner failure");
      },
    });
    expect(attempts).toBeGreaterThan(0);
    expect(s.texts("em").filter((text) => text.startsWith("specification caps:"))).toHaveLength(1);
    expect(s.withStore((st) => st.eventsOfKind("spec.cap-reminded"))).toHaveLength(1);
  });

  test("queues a cap decision reminder from the real poll command", async () => {
    const s = setup();
    const notice = s.withStore((st) => {
      const id = st.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tl:p1",
        to: "em",
        text: "private finding",
      });
      st.appendEvent("spec.cap-noticed", { card: "A-7", message: id, to: "em" });
      return id;
    });
    s.time.now = 602_000;
    expect((await s.cli(["poll"])).code).toBe(0);
    expect(s.texts("em").filter((text) => text.startsWith("specification caps:"))).toHaveLength(1);
    expect((await s.cli(["poll"])).code).toBe(0);
    expect(s.texts("em").filter((text) => text.startsWith("specification caps:"))).toHaveLength(1);
    s.withStore((st) => st.appendEvent("spec.decision", { card: "A-7", notice, choice: "owner" }));
    s.time.now += 1_800_000;
    await s.cli(["poll"]);
    expect(s.texts("em").filter((text) => text.startsWith("specification caps:"))).toHaveLength(1);
  });

  test("tells each ready card once", async () => {
    const t = tracker();
    t.put("A-1", "Todo", "one");
    t.put("A-2", "Todo", "two");
    const s = setup(oneProject, { c1: t });
    const first = await s.cli(["poll"]);
    expect(first).toMatchObject({ code: 0, out: "p1: 2 told\n" });
    expect(s.texts("tl:p1")).toEqual([tell("A-1", "one"), tell("A-2", "two")]);
    s.withStore((st) =>
      expect(st.messagesOf(["tl:p1"]).map((m) => [m.type, m.from_addr])).toEqual([
        ["message", "poll"],
        ["message", "poll"],
      ]),
    );
    expect(await s.cli(["poll"])).toMatchObject({ code: 0, out: "p1: 0 told\n" });
    expect(s.texts("tl:p1")).toHaveLength(2);
  });

  test("a card that leaves ready and returns is told once per return", async () => {
    const t = tracker();
    t.put("A-1", "Todo", "one");
    t.put("A-2", "Todo", "two");
    const s = setup(oneProject, { c1: t });
    await s.cli(["poll"]);
    t.put("A-1", "In Progress", "one");
    await s.cli(["poll"]);
    expect(s.texts("tl:p1")).toHaveLength(2);
    expect(s.withStore((st) => st.toldReadyCards("p1"))).toEqual(["A-2"]);
    t.put("A-1", "Todo", "one");
    await s.cli(["poll"]);
    expect(s.texts("tl:p1")).toHaveLength(3);
    expect(s.texts("tl:p1")[2]).toBe(tell("A-1", "one"));
    await s.cli(["poll"]);
    expect(s.texts("tl:p1")).toHaveLength(3);
  });

  test("an empty ready list forgets every told card of the project", async () => {
    const t = tracker();
    t.put("A-1", "Todo", "one");
    const s = setup(oneProject, { c1: t });
    await s.cli(["poll"]);
    t.put("A-1", "In Progress", "one");
    await s.cli(["poll"]);
    expect(s.withStore((st) => st.toldReadyCards("p1"))).toEqual([]);
    t.put("A-1", "Todo", "one");
    await s.cli(["poll"]);
    expect(s.texts("tl:p1")).toHaveLength(2);
  });

  test("a new card is told once", async () => {
    const t = tracker();
    t.put("A-1", "Todo", "one");
    const s = setup(oneProject, { c1: t });
    await s.cli(["poll"]);
    t.put("A-3", "Todo", "three");
    await s.cli(["poll"]);
    expect(s.texts("tl:p1").slice(1)).toEqual([tell("A-3", "three")]);
    await s.cli(["poll"]);
    expect(s.texts("tl:p1")).toHaveLength(2);
  });

  test("a failed tell leaves the card for the next poll", async () => {
    const t = tracker();
    t.put("A-1", "Todo", "one");
    t.put("A-2", "Todo", "two");
    const s = setup(oneProject, { c1: t });
    const { factory } = s;
    const config = oneProject;
    await s.withStoreAsync(async (store) => {
      const add = store.addMessage.bind(store);
      store.addMessage = (m) => {
        if (m.text.includes("A-1")) throw new Error("disk full");
        return add(m);
      };
      const { pollOnce } = await import("../../../src/poll/poll.ts");
      const report = await pollOnce({
        store,
        clock: new FakeClock(1_000),
        config,
        env: s.env,
        tracker: factory,
      });
      expect(report.projects).toMatchObject([
        { project: "p1", told: 1, failedTells: [{ card: "A-1", detail: "disk full" }] },
      ]);
    });
    expect(s.withStore((st) => st.toldReadyCards("p1"))).toEqual(["A-2"]);
    expect(s.texts("tl:p1")).toEqual([tell("A-2", "two")]);
    expect(await s.cli(["poll"])).toMatchObject({ code: 0, out: "p1: 1 told\n" });
    expect(s.texts("tl:p1")).toEqual([tell("A-2", "two"), tell("A-1", "one")]);
  });

  test("the exit code is 1 when a tell fails", async () => {
    const t = tracker();
    t.put("A-1", "Todo", "one");
    const s = setup(oneProject, { c1: t });
    await s.cli(["poll"]);
    t.put("A-2", "Todo", "two");
    // A trigger makes the next message insert fail, as a full disk would.
    const db = new Database(s.dbPath);
    db.run(
      "CREATE TRIGGER no_tell BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );
    db.close();
    const res = await s.cli(["poll"]);
    expect(res.code).toBe(1);
    expect(res.out).toBe("p1: 0 told\n");
    expect(res.err).toContain("could not tell A-2");
  });

  test("with no tl session, a poll stores the tell and never starts a process", async () => {
    const t = tracker();
    t.put("A-1", "Todo", "one");
    const s = setup(oneProject, { c1: t });
    await s.cli(["poll"]);
    expect(s.withStore((st) => st.listSessions())).toEqual([]);
    expect(s.withStore((st) => st.pendingMessages(["tl:p1"]))).toHaveLength(1);
    s.withStore((st) =>
      st.insertSession({
        session_id: "s1",
        name: "tl:p1",
        role: "tl",
        card_id: null,
        project: "p1",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
    s.withStore((st) => st.recordSessionExit("s1", null));
    const before = s.withStore((st) => st.listSessions());
    t.put("A-3", "Todo", "three");
    expect((await s.cli(["poll"])).code).toBe(0);
    expect(s.texts("tl:p1")).toHaveLength(2);
    expect(s.withStore((st) => st.listSessions())).toEqual(before);
  });

  test("an outage gives the owner one message and clears when the tracker returns", async () => {
    const t = tracker();
    t.put("A-1", "Todo", "one");
    const s = setup(oneProject, { c1: t });
    const text = 'cannot read the ready cards of project p1: connection "c1": request failed: down';
    t.failWith = { kind: "request-failed", detail: "down" };
    const first = await s.cli(["poll"]);
    expect(first).toMatchObject({
      code: 1,
      out: 'p1: failed: connection "c1": request failed: down\n',
    });
    expect(s.texts("em")).toEqual([text]);
    s.withStore((st) => expect(st.messagesOf(["em"])[0]?.from_addr).toBe("poll"));
    expect((await s.cli(["poll"])).code).toBe(1);
    expect(s.texts("em")).toHaveLength(1);
    t.failWith = null;
    expect((await s.cli(["poll"])).code).toBe(0);
    expect(s.texts("tl:p1")).toEqual([tell("A-1", "one")]);
    t.failWith = { kind: "request-failed", detail: "down" };
    await s.cli(["poll"]);
    expect(s.texts("em")).toHaveLength(2);
  });

  test("a card told before an outage is not told again after it", async () => {
    const t = tracker();
    t.put("A-1", "Todo", "one");
    const s = setup(oneProject, { c1: t });
    await s.cli(["poll"]);
    t.failWith = { kind: "request-failed", detail: "down" };
    await s.cli(["poll"]);
    await s.cli(["poll"]);
    t.failWith = null;
    await s.cli(["poll"]);
    expect(s.texts("tl:p1")).toEqual([tell("A-1", "one")]);
  });

  test("a missing key is an outage", async () => {
    const t = tracker();
    const s = setup(oneProject, { c1: t });
    s.env.KEY_C1 = undefined;
    expect((await s.cli(["poll"])).code).toBe(1);
    expect(s.texts("em")).toEqual([
      'cannot read the ready cards of project p1: connection "c1": the API key variable KEY_C1 is not set',
    ]);
  });

  test("a key in the tracker error is redacted in the owner message", async () => {
    const t = tracker();
    t.failWith = { kind: "request-failed", detail: "rejected sekret" };
    const s = setup(oneProject, { c1: t });
    s.env.KEY_C1 = "sekret";
    await s.cli(["poll"]);
    const [owner] = s.texts("em");
    expect(owner).toContain("[redacted]");
    expect(owner).not.toContain("sekret");
  });

  test("a failing project does not stop the later ones", async () => {
    const c2 = tracker();
    c2.failWith = { kind: "request-failed", detail: "down" };
    const c1 = tracker();
    c1.put("A-1", "Todo", "one");
    const cfg = {
      connections: {
        c1: connection("KEY_C1"),
        c2: connection("KEY_C2"),
        c4: connection("KEY_C4"),
      },
      projects: {
        p2: { repo: "/r/o/two", connection: "c2" },
        p4: { repo: "/r/o/four", connection: "c4" },
        p1: { repo: "/r/o/one", connection: "c1" },
        p3: { repo: "/r/o/three" },
      },
    } satisfies Config;
    const s = setup(cfg, { c1, c2, c4: tracker() });
    const res = await s.cli(["poll"]);
    expect(res.code).toBe(1);
    const lines = res.out.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toStartWith("p2: failed: ");
    expect(lines[1]).toStartWith("p4: failed: ");
    expect(lines[2]).toBe("p1: 1 told");
    expect(s.texts("tl:p1")).toEqual([tell("A-1", "one")]);
    const owner = s.texts("em");
    expect(owner).toHaveLength(2);
    expect(owner[0]).toContain("project p2");
    expect(owner[1]).toContain("project p4");
  });

  test("with no project that has a connection it says so and exits 0", async () => {
    const s = setup({ projects: { p3: { repo: "/r/o/three" } } }, {});
    expect(await s.cli(["poll"])).toMatchObject({ code: 0, out: "no projects to poll\n" });
  });

  test("an argument is a usage error and stores nothing", async () => {
    const t = tracker();
    t.put("A-1", "Todo", "one");
    const s = setup(oneProject, { c1: t });
    const res = await s.cli(["poll", "extra"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("usage: devd poll");
    expect(s.texts("tl:p1")).toEqual([]);
  });

  test("--help lists poll", async () => {
    const s = setup();
    expect((await s.cli(["--help"])).out).toContain("  poll ");
  });
});

describe("devd poll follow-ups", () => {
  const twoTrackers = () => ({ c1: tracker(), c2: tracker() });
  const finish = (s: ReturnType<typeof setup>, card: string, kind = "card.done") =>
    s.withStore((st) => st.appendEvent(kind, { card, session: "x" }));
  const add = (s: ReturnType<typeof setup>, conn: string, card: string, text = "later") =>
    s.withStore((st) => st.addFollowup(conn, card, text));

  test("tells the tech lead that a test-time follow-up is a target, not a failure", async () => {
    const s = setup(twoProjects, twoTrackers());
    const text =
      "Cut the test times: unit took 158 s, target 150 s. verify passed; a target is not a limit and fails nothing";
    const a = add(s, "c1", "A-1", text);
    finish(s, "A-1", "card.done");
    expect(await s.cli(["poll"])).toMatchObject({ code: 0 });
    expect(s.texts("tl:p1")).toEqual([
      `follow-up ${a} on card A-1 (card is done): ${text}. End it with devd followup drop ${a} --reason <text>, or file it as a card.`,
    ]);
  });

  test("tells the tech lead of the connection once, in the right project", async () => {
    const s = setup(twoProjects, twoTrackers());
    const a = add(s, "c1", "A-1", "tidy up");
    const b = add(s, "c2", "A-1", "check");
    finish(s, "A-1", "card.done");
    const first = await s.cli(["poll"]);
    expect(first).toMatchObject({ code: 0 });
    expect(first.out.split("\n")).toEqual([
      "p1: 0 told",
      "p1: follow-ups: 1 told, 0 to owner",
      "p2: 0 told",
      "p2: follow-ups: 1 told, 0 to owner",
      "",
    ]);
    expect(s.texts("tl:p1")).toEqual([
      `follow-up ${a} on card A-1 (card is done): tidy up. End it with devd followup drop ${a} --reason <text>, or file it as a card.`,
    ]);
    expect(s.texts("tl:p2")).toHaveLength(1);
    expect(s.texts("tl:p2")[0]).toContain(`follow-up ${b} `);
    for (let i = 0; i < 5; i++) {
      expect(await s.cli(["poll"])).toMatchObject({ code: 0, out: "p1: 0 told\np2: 0 told\n" });
    }
    expect(s.texts("tl:p1")).toHaveLength(1);
    expect(s.texts("tl:p2")).toHaveLength(1);
  });

  test("a blocked card says blocked and a follow-up on another connection stays away", async () => {
    const s = setup(twoProjects, twoTrackers());
    add(s, "c2", "A-2");
    finish(s, "A-2", "card.blocked");
    const res = await s.cli(["poll"]);
    expect(res.out).toBe("p1: 0 told\np2: 0 told\np2: follow-ups: 1 told, 0 to owner\n");
    expect(s.texts("tl:p1")).toEqual([]);
    expect(s.texts("tl:p2")[0]).toContain("(card is blocked)");
  });

  test("a card with no completion event is not told", async () => {
    const s = setup(oneProject);
    add(s, "c1", "A-1");
    expect(await s.cli(["poll"])).toMatchObject({ code: 0, out: "p1: 0 told\n" });
    expect(s.texts("tl:p1")).toEqual([]);
  });

  test("the owner delay is 24 hours", () => {
    // Read through the module so a run against code without the export still loads this file.
    expect(pollModule.FOLLOWUP_OWNER_AFTER_MS).toBe(DAY);
  });

  test("the owner is told once, 24 hours after the tell", async () => {
    const s = setup(oneProject);
    const id = add(s, "c1", "A-1");
    finish(s, "A-1");
    await s.cli(["poll"]);
    s.time.now = 1_000 + DAY - 1;
    expect(await s.cli(["poll"])).toMatchObject({ code: 0, out: "p1: 0 told\n" });
    expect(s.texts("em")).toEqual([]);
    s.time.now += 1;
    const res = await s.cli(["poll"]);
    expect(res.out).toBe("p1: 0 told\np1: follow-ups: 0 told, 1 to owner\n");
    const [owner] = s.texts("em");
    expect(owner).toBe(
      `follow-up ${id} of project p1 on card A-1 has been open for 24 hours since the tech lead was told: later`,
    );
    for (let i = 0; i < 10; i++) await s.cli(["poll"]);
    s.time.now += 2 * DAY;
    await s.cli(["poll"]);
    expect(s.texts("em")).toHaveLength(1);
  });

  test("a tell acked after the poll chose it as due gives no owner message and no failure", async () => {
    const s = setup(oneProject);
    const id = add(s, "c1", "A-1");
    finish(s, "A-1");
    await s.cli(["poll"]);
    s.time.now = 1_000 + DAY;
    const chosen: number[] = [];
    const due = Store.prototype.followupsDueForOwner;
    Store.prototype.followupsDueForOwner = function (this: Store, ...a) {
      const rows = due.apply(this, a);
      chosen.push(...rows.map((r) => r.id));
      const ids = this.messagesOf(["tl:p1"]).map((m) => m.id);
      this.ackMessages(ids, ["tl:p1"]);
      return rows;
    };
    let res: { code: number; out: string; err: string };
    try {
      res = await s.cli(["poll"]);
    } finally {
      Store.prototype.followupsDueForOwner = due;
    }
    expect(res).toMatchObject({ code: 0, out: "p1: 0 told\n" });
    expect(chosen).toEqual([id]);
    expect(res.err).not.toContain("follow-up");
    expect(s.texts("em")).toEqual([]);
  });

  test("a follow-up dropped at 23 hours gives no owner message", async () => {
    const s = setup(oneProject);
    const id = add(s, "c1", "A-1");
    finish(s, "A-1");
    await s.cli(["poll"]);
    s.time.now = 1_000 + 23 * 60 * 60 * 1000;
    s.withStore((st) => st.dropFollowup("c1", id, "no"));
    s.time.now = 1_000 + 25 * 60 * 60 * 1000;
    expect((await s.cli(["poll"])).out).toBe("p1: 0 told\n");
    expect(s.texts("em")).toEqual([]);
  });

  test("a failing tell does not stop the next, and the next poll retries it", async () => {
    const s = setup(oneProject);
    const id1 = add(s, "c1", "A-1", "first");
    const id2 = add(s, "c1", "A-1", "second");
    finish(s, "A-1");
    const db = new Database(s.dbPath);
    db.run(
      `CREATE TRIGGER no_first BEFORE INSERT ON messages WHEN NEW.text LIKE '%first%'
       BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    );
    db.close();
    const res = await s.cli(["poll"]);
    expect(res.code).toBe(1);
    expect(res.out).toBe("p1: 0 told\n");
    expect(res.err).toContain("refused");
    expect(s.texts("tl:p1")).toEqual([]);
    const db2 = new Database(s.dbPath);
    db2.run("DROP TRIGGER no_first");
    db2.close();
    expect(await s.cli(["poll"])).toMatchObject({
      code: 0,
      out: "p1: 0 told\np1: follow-ups: 2 told, 0 to owner\n",
    });
    expect(s.texts("tl:p1")).toHaveLength(1);
    expect(s.texts("tl:p1")[0]).toContain(`follow-up ${id1} `);
    expect(s.texts("tl:p1")[0]).toContain(`follow-up ${id2} `);
  });

  test("a failing owner tell does not stop the next, and the next poll retries it", async () => {
    const s = setup(oneProject);
    const id1 = add(s, "c1", "A-1", "first");
    const id2 = add(s, "c1", "A-1", "second");
    finish(s, "A-1");
    await s.cli(["poll"]);
    const db = new Database(s.dbPath);
    db.run(
      `CREATE TRIGGER no_first BEFORE INSERT ON messages
       WHEN NEW.to_addr = 'em' AND NEW.text LIKE '%first%'
       BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    );
    db.close();
    s.time.now = 1_000 + DAY;
    const res = await s.cli(["poll"]);
    expect(res.code).toBe(1);
    expect(res.out).toBe("p1: 0 told\np1: follow-ups: 0 told, 1 to owner\n");
    expect(res.err).toContain(`follow-up ${id1}`);
    expect(s.texts("em")).toHaveLength(1);
    expect(s.texts("em")[0]).toContain(`follow-up ${id2} `);
    const db2 = new Database(s.dbPath);
    db2.run("DROP TRIGGER no_first");
    db2.close();
    expect((await s.cli(["poll"])).code).toBe(0);
    expect(s.texts("em")).toHaveLength(2);
  });

  test("an unreadable tracker still gets its follow-up tell and one outage item", async () => {
    const t = tracker();
    t.failWith = { kind: "request-failed", detail: "down" };
    const s = setup(oneProject, { c1: t });
    add(s, "c1", "A-1");
    finish(s, "A-1");
    const res = await s.cli(["poll"]);
    expect(res.code).toBe(1);
    expect(res.out).toBe(
      'p1: failed: connection "c1": request failed: down\np1: follow-ups: 1 told, 0 to owner\n',
    );
    await s.cli(["poll"]);
    expect(s.texts("tl:p1")).toHaveLength(1);
    expect(s.texts("em")).toHaveLength(1);
  });
});

describe("devd poll projects the stored card stage", () => {
  const queueDone = (s: ReturnType<typeof setup>, card: string, landed: boolean) =>
    s.withStore((st) => {
      if (landed) {
        st.appendEvent("card.landed", { card, connection: "c1" });
        st.recordLanding(CardId.parse(card), "a".repeat(40));
        st.recordPmvVerdict(
          {
            card_id: CardId.parse(card),
            commit_sha: "a".repeat(40),
            verdict: "PASS",
            criteria: "[]",
          },
          { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
        );
      }
      st.setCardStage(card, "todo", "done", "test", { connection: "c1" });
    });

  test("a landed card reaches done and the card it blocked is told in the same poll", async () => {
    const t = tracker();
    t.put("A-1", "In Review", "one");
    t.put("A-2", "Backlog", "two", "", { blockedBy: [{ id: LinearId.parse("A-1"), done: false }] });
    const setState = t.setState.bind(t);
    t.setState = async (id, stateId) => {
      const moved = await setState(id, stateId);
      if (id === "A-1") {
        t.put("A-2", "Todo", "two", "", { blockedBy: [{ id: LinearId.parse("A-1"), done: true }] });
      }
      return moved;
    };
    const s = setup(oneProject, { c1: t });
    queueDone(s, "A-1", true);
    const res = await s.cli(["poll"]);
    expect(res).toMatchObject({ code: 0, out: "p1: 1 told\n" });
    expect(res.err).not.toContain("warning");
    expect(t.cards.get("A-1")?.state.name).toBe("Done");
    expect(s.texts("tl:p1")).toEqual([tell("A-2", "two")]);
  });

  test("a move the tracker rejects stays pending, warns once and is applied by the next poll", async () => {
    const t = tracker();
    t.put("A-1", "In Review", "one");
    t.failOps.add("setState");
    const s = setup(oneProject, { c1: t });
    queueDone(s, "A-1", true);
    const res = await s.cli(["poll"]);
    expect(res.code).toBe(0);
    expect(res.err.match(/devd poll: warning: .*A-1/g) ?? []).toHaveLength(1);
    expect(t.cards.get("A-1")?.state.name).toBe("In Review");
    t.failOps.clear();
    const next = await s.cli(["poll"]);
    expect(next.code).toBe(0);
    expect(next.err).not.toContain("warning");
    expect(t.cards.get("A-1")?.state.name).toBe("Done");
  });
});

describe("devd poll: idle machines", () => {
  const withMachine = {
    ...oneProject,
    machines: {
      vm: {
        slots: 1,
        ssh: { host: "vm.tail.net", user: "dev", key: "/keys/id" },
        provider: { kind: "gce", project: "p", zone: "z", instance: "vm1", account: "a@b.c" },
      },
    },
  } satisfies Config;
  const MIN = 60_000;

  function idleVm(liveStdout: string, sessionsModel = false) {
    const s = setup(sessionsModel ? { ...withMachine, claude_model: "m" } : withMachine);
    s.time.now = 40 * MIN;
    s.withStore((st) =>
      st.setMachinePower({
        machine: "vm",
        state: "running",
        changed_at: 0,
        idle_polls: 15,
        idle_since: 0,
      }),
    );
    const providers = fakeProviders({ vm1: "running" });
    const transport = routedTransport((c) =>
      ran(
        0,
        c.argv[2] === "login" ? '{"logged_in":true}' : (cleanOutsideRead(c.argv) ?? liveStdout),
      ),
    );
    return { s, providers, transport };
  }

  test("stops a machine with no session through its provider and warns of nothing", async () => {
    const { s, providers, transport } = idleVm(
      '{"result":"ok","sessions":[],"foreign":[],"load1":0.1,"cores":4}',
      true,
    );
    const runner = () => new StubRunner();
    const res = await s.cli(["poll"], { providers: providers.factory, transport, runner });
    expect(res.code).toBe(0);
    expect(res.err).not.toContain("warning");
    expect(providers.calls.filter((c) => c.method === "stop")).toHaveLength(1);
    expect(s.withStore((st) => st.getMachinePower("vm"))).toEqual({
      machine: "vm",
      state: "stopped",
      changed_at: 40 * MIN,
      idle_polls: 0,
      idle_since: null,
    });
    const before = transport.calls.length;
    await s.cli(["poll"], {
      providers: fakeProviders({ vm1: "stopped" }).factory,
      transport,
      runner,
    });
    expect(transport.calls).toHaveLength(before);
  });

  test("warns when session dependencies cannot be opened", async () => {
    const { s, providers, transport } = idleVm(
      '{"result":"ok","sessions":[],"foreign":[],"load1":0.1,"cores":4}',
    );
    const res = await s.cli(["poll"], { providers: providers.factory, transport });
    expect(res.err).toContain("devd poll: warning: sessions not checked:");
    expect(res.err).toContain("set claude_model");
  });

  test("a load_fraction edited in config.json between two polls applies to the second", async () => {
    const busy = '{"result":"ok","sessions":[],"foreign":[],"load1":3,"cores":4}';
    const { s, providers, transport } = idleVm(busy);
    const path = join(s.home, ".devd", "config.json");
    const write = (load_fraction: number) =>
      writeFileSync(
        path,
        JSON.stringify({ ...withMachine, sweep: { idle_minutes: 1, load_fraction } }),
      );
    const stops = () => providers.calls.filter((c) => c.method === "stop").length;
    write(0.5);
    const first = await s.cli(["poll"], { providers: providers.factory, transport });
    expect(first.err).toContain("machine vm: busy outside devd: load 3 on 4 cores");
    expect(stops()).toBe(0);
    write(4);
    // The busy look of the first poll paused the next look for 20 s.
    s.time.now += MIN;
    const second = await s.cli(["poll"], { providers: providers.factory, transport });
    s.time.now += MIN;
    const third = await s.cli(["poll"], { providers: providers.factory, transport });
    expect(second.err + third.err).not.toContain("busy outside devd");
    expect(stops()).toBe(1);
  });

  test("a machine that does not answer is a warning and stays running", async () => {
    const { s, providers, transport } = idleVm("not json");
    const res = await s.cli(["poll"], { providers: providers.factory, transport });
    expect(res.code).toBe(0);
    expect(res.err).toContain("devd poll: warning: machine vm: could not list its sessions");
    expect(providers.calls.filter((c) => c.method === "stop")).toHaveLength(0);
    expect(s.withStore((st) => st.getMachinePower("vm")?.state)).toBe("running");
  });
});

describe("devd poll: login check", () => {
  const withWorker = {
    ...oneProject,
    machines: { w1: { slots: 1, ssh: { host: "w1.tail.net", user: "dev", key: "/keys/id" } } },
  } satisfies Config;
  const owner = (s: ReturnType<typeof setup>) =>
    s.texts("em").filter((t) => t.startsWith("devd login"));

  function probe() {
    const calls = { logged: 0 };
    const p = fakeProbe({
      claudeLoggedIn: async () => {
        calls.logged++;
        return false;
      },
    });
    return { calls, p };
  }
  const loginTransport = () =>
    routedTransport((c) =>
      c.argv[2] === "login"
        ? ran(0, '{"logged_in":false}\n')
        : ran(
            0,
            cleanOutsideRead(c.argv) ??
              '{"result":"ok","sessions":[],"foreign":[],"load1":0,"cores":4}',
          ),
    );

  test("one run checks HQ and the worker, tells once, and an hour later tells no more", async () => {
    const s = setup(withWorker);
    const { calls, p } = probe();
    const transport = loginTransport();
    const extra = { probe: p, which: () => "/bin/claude", transport };
    const first = await s.cli(["poll"], extra);
    expect(first.code).toBe(0);
    expect(calls.logged).toBe(1);
    expect(owner(s)).toHaveLength(2);
    expect(
      s.withStore((st) => st.eventsOfKind("login.check", "login.flag").map((e) => e.kind)),
    ).toEqual(["login.flag", "login.flag", "login.check"]);
    s.time.now += 600_000;
    await s.cli(["poll"], extra);
    expect(calls.logged).toBe(1);
    s.time.now += 3_000_000;
    await s.cli(["poll"], extra);
    expect(calls.logged).toBe(2);
    expect(owner(s)).toHaveLength(2);
  });

  test("a worker config makes no login call and no local probe", async () => {
    const s = setup({
      ...withWorker,
      hq: { host: "hq.tail.net", user: "dev", key: "/k" },
    });
    const { calls, p } = probe();
    const transport = loginTransport();
    await s.cli(["poll"], { probe: p, which: () => "/bin/claude", transport });
    expect(calls.logged).toBe(0);
    expect(transport.calls.filter((c) => c.argv[2] === "login")).toHaveLength(0);
  });

  test.each<[string, "newestEventOfKind" | "appendEvent"]>([
    ["the stage throws", "newestEventOfKind"],
    ["the final login.check write throws", "appendEvent"],
  ])("%s: a warning, the same exit code, and the idle sweep still runs", async (_n, method) => {
    const s = setup({
      ...oneProject,
      machines: {
        vm: {
          slots: 1,
          ssh: { host: "vm.tail.net", user: "dev", key: "/keys/id" },
          provider: { kind: "gce", project: "p", zone: "z", instance: "vm1", account: "a@b.c" },
        },
      },
    });
    s.time.now = 40 * 60_000;
    s.withStore((st) =>
      st.setMachinePower({
        machine: "vm",
        state: "running",
        changed_at: 0,
        idle_polls: 15,
        idle_since: 0,
      }),
    );
    const providers = fakeProviders({ vm1: "running" });
    const transport = routedTransport((c) =>
      ran(
        0,
        c.argv[2] === "login"
          ? '{"logged_in":true}'
          : (cleanOutsideRead(c.argv) ??
              '{"result":"ok","sessions":[],"foreign":[],"load1":0.1,"cores":4}'),
      ),
    );
    const proto = Store.prototype;
    const originalNewest = proto.newestEventOfKind;
    const originalAppend = proto.appendEvent;
    proto.newestEventOfKind = function (this: Store, ...kinds: string[]) {
      if (method === "newestEventOfKind" && kinds[0] === "login.check")
        throw new Error("store broke");
      return originalNewest.apply(this, kinds);
    };
    proto.appendEvent = function (this: Store, kind, data) {
      if (method === "appendEvent" && kind === "login.check") throw new Error("store broke");
      return originalAppend.call(this, kind, data);
    };
    try {
      const res = await s.cli(["poll"], { providers: providers.factory, transport });
      expect(res.code).toBe(0);
      expect(res.err).toContain("store broke");
      expect(providers.calls.filter((c) => c.method === "stop")).toHaveLength(1);
    } finally {
      proto.newestEventOfKind = originalNewest;
      proto.appendEvent = originalAppend;
    }
  });
});
