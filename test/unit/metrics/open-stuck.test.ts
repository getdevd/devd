import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { OpenStuckEvent, OpenStuckInput } from "../../../src/metrics/open-stuck.ts";
import { tempDir } from "../../helpers/tmp.ts";

const Body = z.object({
  days: z.array(
    z.object({
      day: z.string(),
      stuck_count: z.number(),
      stuck: z.array(z.object({ card: z.string() })),
      owner_asks: z.object({ total: z.number() }),
    }),
  ),
});

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const D1 = Date.UTC(2026, 9, 20);
const D2 = D1 + DAY;
const NOW = D2 + 12 * HOUR;

let nextId = 1;
const ev = (at: number, kind: string, data: Record<string, unknown>): OpenStuckEvent => ({
  id: nextId++,
  at,
  kind,
  data,
});
const moved = (at: number, card: string, state: string) => ev(at, "card.moved", { card, state });
const landed = (at: number, card: string) => ev(at, "card.landed", { card });
const verdict = (at: number, card: string, v: string) =>
  ev(at, "pmv.verdict", { card, commit: "c", verdict: v });
const idle = (at: number, session: string) => ev(at, "session.idle", { session });
const exit = (at: number, session: string) => ev(at, "session.exit", { session });
const resume = (at: number, session: string) => ev(at, "session.resume", { session });
const active = (at: number, session: string) => ev(at, "session.active", { session });
const sess = (card: string, started_at: number) => ({
  session_id: `eng-${card}`,
  role: "engineer",
  card_id: card,
  started_at,
});

function fixture(): OpenStuckInput {
  const events = [
    // A: in progress 2 days before the window, its Engineer exited then.
    moved(D1 - 2 * DAY, "A-1", "in_progress"),
    exit(D1 - 2 * DAY, "eng-A-1"),
    // B: a running Engineer with no events for 6 hours.
    moved(D1 + HOUR, "B-1", "in_progress"),
    // H: moved by devd to in review at day 2 00:00; closed in the tracker only.
    moved(D2, "H-1", "in_review"),
    // C: landed, FAIL verdict and a release wait.
    moved(D1 + HOUR, "C-1", "in_progress"),
    landed(D1 + 2 * HOUR, "C-1"),
    verdict(D1 + 3 * HOUR, "C-1", "FAIL"),
    // D: landed, FAIL, no wait, 5 hours on day 2.
    moved(D2 + HOUR, "D-1", "in_progress"),
    landed(D2 + 2 * HOUR, "D-1"),
    verdict(D2 + 3 * HOUR, "D-1", "FAIL"),
    // E: landed 3 hours ago, no verdict.
    moved(D2 + 8 * HOUR, "E-1", "in_progress"),
    landed(D2 + 9 * HOUR, "E-1"),
    // F: landed, no verdict for 5 hours on day 1, then done.
    moved(D1 + HOUR, "F-1", "in_progress"),
    landed(D1 + 2 * HOUR, "F-1"),
    moved(D1 + 8 * HOUR, "F-1", "done"),
    // G: its Engineer idle for 5 hours.
    moved(D1 + 30 * MIN, "G-1", "in_progress"),
    idle(D1 + HOUR, "eng-G-1"),
    active(D1 + 6 * HOUR, "eng-G-1"),
    // J: start, exit, resume, 6 hours of work with no events, exit, resume; devd re-moves the
    // card each time the Engineer exits.
    moved(D1, "J-1", "in_progress"),
    exit(D1 + 10 * MIN, "eng-J-1"),
    resume(D1 + 20 * MIN, "eng-J-1"),
    exit(D1 + 380 * MIN, "eng-J-1"),
    moved(D1 + 380 * MIN, "J-1", "in_progress"),
    resume(D1 + 390 * MIN, "eng-J-1"),
    exit(D2 + HOUR, "eng-J-1"),
    moved(D2 + HOUR, "J-1", "in_progress"),
    resume(D2 + HOUR + 10 * MIN, "eng-J-1"),
    // K: stuck from the start of day 1, done at day 2 01:00.
    moved(D1 - 5 * HOUR, "K-1", "in_progress"),
    moved(D2 + HOUR, "K-1", "done"),
    // L: FAIL with no wait, a fix, PASS, done.
    moved(D1 + HOUR, "L-1", "in_progress"),
    landed(D1 + 8 * HOUR, "L-1"),
    exit(D1 + 8 * HOUR, "eng-L-1"),
    verdict(D1 + 8 * HOUR + 30 * MIN, "L-1", "FAIL"),
    landed(D1 + 14 * HOUR, "L-1"),
    verdict(D1 + 15 * HOUR, "L-1", "PASS"),
    moved(D1 + 15 * HOUR + 30 * MIN, "L-1", "done"),
    // M: in review from day 1 03:00, landed, FAIL and a wait, relanded on day 2, FAIL, no wait.
    moved(D1 + 3 * HOUR, "M-1", "in_review"),
    landed(D1 + 8 * HOUR, "M-1"),
    exit(D1 + 8 * HOUR, "eng-M-1"),
    verdict(D1 + 8 * HOUR + 30 * MIN, "M-1", "FAIL"),
    landed(D2 + 6 * HOUR, "M-1"),
    verdict(D2 + 7 * HOUR, "M-1", "FAIL"),
  ];
  return {
    events,
    sessions: [
      sess("A-1", D1 - 2 * DAY - HOUR),
      sess("B-1", D1 + HOUR),
      sess("G-1", D1 + 30 * MIN),
      sess("J-1", D1),
      sess("L-1", D1 + HOUR),
      sess("M-1", D1 + 3 * HOUR),
    ],
    waits: [
      { card_id: "C-1", at: D1 + 3 * HOUR },
      { card_id: "M-1", at: D1 + 8 * HOUR + 30 * MIN },
    ],
    messages: [
      { type: "ask", from_addr: "tl:devd", to_addr: "owner", created_at: D1 + HOUR },
      {
        type: "ask",
        from_addr: "em",
        to_addr: "owner",
        created_at: D1 + 2 * HOUR,
        escalated_from: 1,
      },
      {
        type: "ask",
        from_addr: "em",
        to_addr: "owner",
        created_at: D1 + 3 * HOUR,
        escalated_from: 1,
      },
      { type: "ask", from_addr: "tl:devd", to_addr: "em", created_at: D1 + 4 * HOUR },
      { type: "message", from_addr: "tl:devd", to_addr: "owner", created_at: D1 + 5 * HOUR },
    ],
    trackerClosed: new Set(["H-1"]),
    now: NOW,
    days: 2,
  };
}

const load = async () => {
  const mod = await import("../../../src/metrics/open-stuck.ts").catch(() => null);
  expect(mod?.buildOpenStuckReport).toBeDefined();
  if (mod === null) throw new Error("stuck module missing");
  return mod;
};

test("stuck cards per day, with the first cause that holds", async () => {
  const { buildOpenStuckReport } = await load();
  const r = buildOpenStuckReport(fixture());
  expect(r.days.map((d) => d.day)).toEqual(["2026-10-20", "2026-10-21"]);
  expect(r.days[0]?.stuck).toEqual([
    { card: "A-1", cause: "no-engineer" },
    { card: "F-1", cause: "landed-no-verdict" },
    { card: "G-1", cause: "engineer-idle" },
    { card: "K-1", cause: "no-engineer" },
    { card: "L-1", cause: "fail-no-wait" },
  ]);
  expect(r.days[1]?.stuck).toEqual([
    { card: "A-1", cause: "no-engineer" },
    { card: "D-1", cause: "fail-no-wait" },
    { card: "K-1", cause: "no-engineer" },
    { card: "M-1", cause: "fail-no-wait" },
  ]);
});

test("owner asks split into direct asks and copies, by sender role", async () => {
  const { buildOpenStuckReport } = await load();
  const r = buildOpenStuckReport(fixture());
  expect(r.days[0]?.owner_asks).toEqual({
    total: 3,
    direct: 1,
    copies: 2,
    by_sender: { tl: 1, em: 2 },
  });
  expect(r.days[1]?.owner_asks.total).toBe(0);
});

test("--json holds the numbers of the text output", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), "{}");
  const clock = new FakeClock(D2 - 10 * HOUR);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store did not open");
  const s = opened.value;
  s.appendEvent("card.moved", { card: "A-1", state: "in_progress" });
  s.addMessage({ kind: "session-ask", type: "ask", from: "tl:devd", to: "owner", text: "q" });
  s.addMessage({ kind: "session-ask", type: "ask", from: "tl:devd", to: "owner", text: "q2" });
  s.close();
  const run = async (args: string[]) => {
    let out = "";
    let err = "";
    const nope = () => {
      throw new Error("not used");
    };
    const deps: CliDeps = {
      clock: new FakeClock(D2 + HOUR),
      env: { HOME: home },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: nope,
      reviewer: nope,
      verifyResults: nope,
      runner: nope,
      git: nope,
      codeHost: nope,
      readStdin: async () => "",
    };
    const code = await main(["metrics", "open-stuck", ...args], deps);
    return { code, out, err };
  };
  const json = await run(["--days", "2", "--json"]);
  const text = await run(["--days", "2"]);
  expect(json.code).toBe(0);
  expect(text.code).toBe(0);
  const body = Body.parse(JSON.parse(json.out));
  expect(body.days.map((d) => d.owner_asks.total)).toEqual([2, 0]);
  expect(body.days.map((d) => d.stuck_count)).toEqual([1, 1]);
  const lines = text.out.trimEnd().split("\n");
  body.days.forEach((d, i) => {
    expect(lines[i]).toContain(d.day);
    expect(lines[i]).toContain(`stuck ${d.stuck_count}`);
    expect(lines[i]).toContain(`owner asks ${d.owner_asks.total} `);
    for (const c of d.stuck) expect(lines[i]).toContain(c.card);
  });
  expect((await run(["--days", "0"])).code).not.toBe(0);
});
