/** The owner digest: one at a fixed local hour, and the page that it holds. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { addOwnerNeed, closeOwnerNeed } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { cosRig, T0 } from "../../helpers/cos-rig.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { FakeTransport } from "../../helpers/fake-transport.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { strictScope } from "../../helpers/scope.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";

type Page = typeof import("../../../src/tick/digest-page.ts");
/** Loaded when a test runs, so that the file also loads on a base commit without the module. */
const pageModule = async (): Promise<Page> => {
  const m: Page | null = await import("../../../src/tick/digest-page.ts").catch(() => null);
  expect(m).not.toBeNull();
  if (m === null) throw new Error("digest-page.ts missing");
  return m;
};

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The digests stored for the owner, as the times of the pass that stored each. */
function digestTimes(r: ReturnType<typeof cosRig>): number[] {
  return r.store
    .eventsOfKind("owner.push-class")
    .filter((e) => e.data.push_kind === "digest")
    .map((e) => e.at);
}

/** Runs a pass every 10 minutes from `from` for `days` days. */
async function run(
  r: ReturnType<typeof cosRig>,
  from: number,
  days: number,
  skip?: [number, number],
) {
  r.addEm();
  for (let t = from; t < from + days * DAY; t += 10 * MIN) {
    r.clock.advance(t - r.clock.now());
    if (skip !== undefined && t > skip[0] && t < skip[1]) continue;
    await r.pass();
  }
}

/** Midnight UTC of the day that holds `T0` plus one day: Saturday 2027-01-16. */
const MIDNIGHT = Date.UTC(2027, 0, 16);

describe("digest time of the day", () => {
  test("time: 3 days give 3 digests, each on the first pass at or after 06:00", async () => {
    const r = cosRig();
    await run(r, MIDNIGHT, 3);
    expect(digestTimes(r)).toEqual([
      MIDNIGHT + 6 * HOUR,
      MIDNIGHT + 30 * HOUR,
      MIDNIGHT + 54 * HOUR,
    ]);
  });

  test("time: em.digest_at 09:30 sets the hour", async () => {
    const r = cosRig({ em: { digest_at: "09:30" } });
    // A config that the schema refuses is an assertion failure here, not an error in the pass.
    expect(() => r.readConfig()).not.toThrow();
    await run(r, MIDNIGHT, 2);
    expect(digestTimes(r)).toEqual([MIDNIGHT + 9.5 * HOUR, MIDNIGHT + 33.5 * HOUR]);
  });

  test("time: 06:00 in Europe/London in July is 05:00 UTC", async () => {
    const r = cosRig({ em: { timezone: "Europe/London" } });
    const july = Date.UTC(2027, 6, 1);
    await run(r, july, 1);
    expect(digestTimes(r)).toEqual([july + 5 * HOUR]);
  });

  test("time: a store with no pass between 05:00 and 11:00 gets its digest at 11:00, once", async () => {
    const r = cosRig();
    await run(r, MIDNIGHT, 1, [MIDNIGHT + 5 * HOUR, MIDNIGHT + 11 * HOUR]);
    expect(digestTimes(r)).toEqual([MIDNIGHT + 11 * HOUR]);
  });

  test("time: a refused wake of the chief of staff still stores the digest", async () => {
    const r = cosRig();
    r.refuse.on = true;
    await run(r, MIDNIGHT, 1);
    expect(r.typed).toHaveLength(0);
    expect(digestTimes(r)).toEqual([MIDNIGHT + 6 * HOUR]);
  });

  test("time: a day with no change gets a digest, and with the split off the interval holds", async () => {
    const r = cosRig();
    await run(r, MIDNIGHT, 2);
    const owner = r.store.messagesOf(["owner"]).filter((m) => m.from_addr === "em");
    expect(owner).toHaveLength(2);
  });

  test("time: with the split off, the tick sends a digest each digest_interval_seconds", async () => {
    const home = homeWith({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      em: { digest_interval_seconds: 7200, quiet_start: "10:00", quiet_end: "10:00" },
    });
    const clock = new FakeClock(T0);
    const dbPath = join(home, ".devd", "devd.db");
    const at = (write: (st: Store) => void) => {
      const st = Store.open(dbPath, clock);
      if (!st.ok) throw new Error(st.error.kind);
      try {
        write(st.value);
      } finally {
        st.value.close();
      }
    };
    at((st) =>
      st.insertSession({
        session_id: "id-em",
        name: "em",
        role: "em",
        card_id: null,
        project: null,
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/r",
        status: "running",
        started_at: T0 - 1000,
      }),
    );
    const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: fakeFactory({}).factory,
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
        },
      },
    };
    const sent: number[] = [];
    for (let t = 0; t < 7 * HOUR; t += 10 * MIN) {
      clock.advance(T0 + t - clock.now());
      // A landing in each step, and the last digest read, so that each digest has news to send.
      at((st) => {
        st.appendEvent("card.landed", { card: `A-${t / MIN}` });
        for (const m of st.messagesOf(["em"]))
          if (m.text.startsWith("digest:") && m.acked_at === null) st.ackMessages([m.id], ["em"]);
      });
      await main(["tick"], deps);
      at((st) => {
        const digests = st.eventsOfKind("digest.sent");
        if (digests.length > sent.length) sent.push(clock.now());
      });
    }
    expect(sent.length).toBeGreaterThanOrEqual(3);
    expect(sent.slice(1).map((time, i) => time - (sent[i] ?? 0))).toEqual(
      sent.slice(1).map(() => 2 * HOUR),
    );
  });
});

const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

/** A rig with three projects: p (team A), q (team B) and z (team C, with nothing to show). */
function world(extra: object = {}) {
  const r = cosRig({
    connections: { c: CONN },
    projects: {
      p: { repo: "/r", connection: "c", teams: ["A"], owns: { teams: "A" } },
      q: { repo: "/r", connection: "c", teams: ["B"], owns: { teams: "B" } },
      z: { repo: "/r", connection: "c", teams: ["C"], owns: { teams: "C" } },
    },
    ...extra,
  });
  r.store.useScope(r.readConfig());
  strictScope(r.store);
  const now = T0 + 100 * DAY;
  const at = (t: number) => r.clock.advance(t - r.clock.now());
  const card = (id: string, title: string, stage: "todo" | "in_progress" = "todo") => {
    r.store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(id),
      title,
      state_id: "s",
      state_name: "Todo",
      url: "",
      refreshed_at: now,
      item: JSON.stringify({ id, project: null, milestone: null, labels: [] }),
    });
    r.store.observeCardStage(id, stage);
  };
  const landed = (id: string, t: number, ...verdicts: string[]) => {
    at(t);
    r.store.appendEvent("card.landed", { card: id });
    for (const v of verdicts) {
      at(t + 1000 * (verdicts.indexOf(v) + 1));
      r.store.appendEvent("pmv.verdict", { card: id, verdict: v });
    }
  };
  const engineer = (id: string, status: "running" | "gone", startedAt: number) =>
    r.store.insertSession({
      session_id: `s-${id}`,
      name: `eng:${id}`,
      role: "engineer",
      card_id: id,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status,
      started_at: startedAt,
    });
  const stop = (id: string, t: number, why: string) => {
    engineer(id, "gone", t - HOUR);
    r.store.setWait(`s-${id}`, why, null);
    at(t);
    r.store.appendEvent("session.exit", { session: `s-${id}` });
  };
  const page = async () =>
    (await pageModule()).collectPage(r.store, r.readConfig(), {}, now, now - DAY);
  return { r, now, at, card, landed, engineer, stop, page };
}

/** The numbers of one project block, by name. */
const block = (d: ReturnType<Page["collectPage"]>, name: string) =>
  d.projects.find((p) => p.name === name);

describe("digest page", () => {
  test("page: blocks for the projects with changes, and the meaning of the four numbers", async () => {
    const w = world();
    const { r, now } = w;
    w.card("A-1", "shipped one");
    w.card("A-2", "building live", "in_progress");
    w.card("A-3", "stuck three");
    w.card("A-4", "next four");
    w.card("A-5", "pass then fail");
    w.card("A-6", "fail then pass");
    w.card("A-7", "no verdict");
    w.card("A-8", "older verdict only");
    w.card("A-30", "stopped long ago");
    w.card("A-40", "todo without review");
    w.card("Z-1", "outside scope");
    w.card("B-1", "<script>alert(1)</script>");
    w.card("C-1", "idle project");
    w.landed("A-8", now - 3 * DAY, "PASS");
    w.landed("A-8", now - 5 * HOUR);
    w.landed("A-1", now - 3 * HOUR, "PASS");
    w.landed("A-5", now - 3 * HOUR - 30 * MIN, "PASS", "FAIL");
    w.landed("A-6", now - 2 * HOUR, "FAIL", "PASS");
    w.landed("A-7", now - 2 * HOUR - 30 * MIN);
    w.landed("B-1", now - HOUR, "PASS");
    w.engineer("A-2", "running", now - 6 * HOUR);
    w.stop("A-3", now - 3 * DAY, "waiting on a key");
    w.stop("A-30", now - 60 * DAY, "waiting on an old key");
    for (const id of ["A-4", "A-40", "Z-1", "C-1"]) r.store.observeCardStage(id, "todo");
    for (const id of ["A-4", "Z-1"]) seedSpecState(r.store, id, "PASS", "## Goal\n\nx\n");
    w.at(now);
    const d = await w.page();
    expect(d.projects.map((p) => p.name)).toEqual(["p", "q"]);
    const p = block(d, "p");
    const titles = (cards?: readonly { title: string }[]) =>
      (cards ?? []).map((c) => c.title).sort();
    expect(titles(p?.shipped)).toEqual(["fail then pass", "shipped one"]);
    expect(titles(p?.building)).toEqual([
      "building live",
      "no verdict",
      "older verdict only",
      "pass then fail",
    ]);
    expect(p?.stuck.map((s) => [s.title, s.reason, s.who])).toEqual([
      ["stuck three", "waiting on a key", "tl:p"],
    ]);
    expect(titles(p?.next)).toEqual(["next four"]);
    expect(titles(block(d, "q")?.shipped)).toEqual(["<script>alert(1)</script>"]);
    // The bars: the last 7 local days, oldest first. The 3 landings with PASS of today, and one 3 days ago.
    expect(d.bars).toHaveLength(7);
    expect(d.bars.map((b) => b.shipped)).toEqual([0, 0, 0, 1, 0, 0, 3]);
    const html = (await pageModule()).renderPage(d);
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&#60;script&#62;alert(1)&#60;/script&#62;");
    expect(html).not.toContain("http");
    expect(html).not.toContain("idle project");
    expect(html).not.toContain("Weekly token share");
  });

  test("page: an open need and an unanswered request show their text and wait, closed ones are absent", async () => {
    const w = world();
    const { r, now } = w;
    w.card("A-1", "held card");
    w.at(now - 3 * HOUR);
    addOwnerNeed(r.store, {
      card: "A-1",
      what: "need the staging key",
      env: null,
      machine: "hq",
      project: "p",
      by: "eng:A-1",
    });
    const gone = addOwnerNeed(r.store, {
      card: "A-1",
      what: "need a closed thing",
      env: null,
      machine: "hq",
      project: "p",
      by: "eng:A-1",
    });
    closeOwnerNeed(r.store, gone, "em", "not needed");
    w.at(now - 2 * DAY);
    const open = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em1",
      to: "owner",
      text: "BLOCKED: pick a plan",
    });
    const answered = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em1",
      to: "owner",
      text: "BLOCKED: old question",
    });
    r.store.closeOwnerMessage(answered);
    w.at(now);
    const d = await w.page();
    expect(d.waiting.map((x) => [x.kind, x.text, now - x.since])).toEqual([
      ["request", "BLOCKED: pick a plan", 2 * DAY],
      ["need", "need the staging key", 3 * HOUR],
    ]);
    expect(open).toBeGreaterThan(0);
    const html = (await pageModule()).renderPage(d);
    expect(html).toContain("2 d");
    expect(html).toContain("3 h");
    expect(html).not.toContain("closed thing");
    expect(html).not.toContain("old question");
  });

  test("page: the weekly token share is present only when the warning is due", async () => {
    const w = world({ usage: { weekly_limit: 1000, warn_percent: 80 } });
    const { r, now } = w;
    w.card("A-1", "x");
    w.landed("A-1", now - HOUR, "PASS");
    w.at(now);
    expect((await w.page()).weekShare).toBeNull();
    r.store.insertSession({
      session_id: "s-big",
      name: "big",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: "/x",
      status: "gone",
      started_at: now - HOUR,
    });
    r.store.recordSessionUsage("s-big", {
      input_tokens: 900,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    });
    const d = await w.page();
    expect(d.warnDue).toBe(true);
    expect((await pageModule()).renderPage(d)).toContain("Weekly token share: 90 %");
  });

  test("page: an old landing with no verdict and an old request are counted, and a warned week hides the share", async () => {
    const w = world({ usage: { weekly_limit: 1000, warn_percent: 80 } });
    const { r, now } = w;
    w.card("A-1", "old landing");
    w.landed("A-1", now - 90 * DAY);
    w.at(now - 40 * DAY);
    r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em1",
      to: "owner",
      text: "BLOCKED: old ask",
    });
    w.at(now);
    r.store.insertSession({
      session_id: "s-big",
      name: "big",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: "/x",
      status: "gone",
      started_at: now - HOUR,
    });
    r.store.recordSessionUsage("s-big", {
      input_tokens: 900,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    });
    const d = await w.page();
    expect(block(d, "p")?.building).toEqual([]);
    expect(d.olderLandings).toBe(1);
    expect(d.waiting).toEqual([]);
    expect(d.olderRequests).toBe(1);
    expect(d.weekShare).toBe(90);
    r.store.appendEvent("usage.warned", { week_start: d.weekStart });
    expect((await w.page()).weekShare).toBeNull();
  });

  test("page: two projects on one connection and team take cards by their owns scope", async () => {
    const r = cosRig({
      connections: { c: CONN },
      projects: {
        a: { repo: "/r", connection: "c", teams: ["A"], owns: { projects: "Alpha" } },
        b: { repo: "/r", connection: "c", teams: ["A"], owns: { projects: "Beta" } },
      },
    });
    r.store.useScope(r.readConfig());
    strictScope(r.store);
    const now = T0 + 100 * DAY;
    r.clock.advance(now - r.clock.now());
    const cards: { id: string; project: string }[] = [
      { id: "A-1", project: "Alpha" },
      { id: "A-2", project: "Beta" },
    ];
    for (const { id, project } of cards) {
      r.store.upsertTrackerCard({
        connection: "c",
        linear_id: LinearId.parse(id),
        title: `card ${id}`,
        state_id: "s",
        state_name: "Todo",
        url: "",
        refreshed_at: now,
        item: JSON.stringify({ id, project, milestone: null, labels: [] }),
      });
      r.store.observeCardStage(id, "todo");
      r.store.appendEvent("card.landed", { card: id });
      r.store.appendEvent("pmv.verdict", { card: id, verdict: "PASS" });
    }
    const d = (await pageModule()).collectPage(r.store, r.readConfig(), {}, now + 1, now - DAY);
    expect(d.projects.map((p) => [p.name, p.shipped.map((c) => c.card)])).toEqual([
      ["a", ["A-1"]],
      ["b", ["A-2"]],
    ]);
  });

  test("page: the message has 3 lines with the path, the file is private and 30 pages remain", async () => {
    const w = world();
    const { r } = w;
    const dir = join(r.dot, "digests");
    mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 31; i++) {
      const name = `2026-11-${String(i).padStart(2, "0")}.html`;
      writeFileSync(join(dir, name), "old");
      utimesSync(join(dir, name), 1, 1);
    }
    writeFileSync(join(dir, "notes.txt"), "keep");
    w.card("A-1", "shipped one");
    w.at(Date.UTC(2027, 0, 16, 5));
    w.landed("A-1", Date.UTC(2027, 0, 16, 5, 30), "PASS");
    r.addEm();
    w.at(Date.UTC(2027, 0, 16, 6, 10));
    await r.pass();
    const msg = r.store.messagesOf(["owner"]).find((m) => m.from_addr === "em");
    const lines = msg?.text.split("\n") ?? [];
    expect(lines.length).toBeLessThanOrEqual(3);
    const path = join(dir, "2027-01-16.html");
    expect(lines).toContain(path);
    expect(lines[0]).toBe("1 shipped.");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toContain("shipped one");
    const left = readdirSync(dir).sort();
    expect(left).toContain("notes.txt");
    expect(left.filter((f) => f.endsWith(".html"))).toHaveLength(30);
    expect(left).not.toContain("2026-11-01.html");
    expect(left).not.toContain("2026-11-02.html");
    expect(left).toContain("2026-11-03.html");
  });
});
