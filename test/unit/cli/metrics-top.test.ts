/** `devd metrics top`: the four metrics per UTC day, seeded through the store's own writers. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const H = 3_600_000;
const iso = (s: string) => Date.parse(s);

type Seed = {
  readonly dir: string;
  readonly clock: FakeClock;
  readonly store: Store;
  readonly at: (ms: number) => void;
  readonly verified: (card: string, done: number, pass: number) => void;
  readonly session: (
    id: string,
    card: string,
    start: number,
    opts?: { verifier?: boolean; tokens?: [number, number, number, number] },
  ) => void;
};

function seed(): Seed {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"));
  writeFileSync(
    join(dir, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const clock = new FakeClock(iso("2026-01-01T00:00:00Z"));
  const path = join(dir, ".devd", "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const raw = new Database(path);
  const at = (ms: number) => clock.advance(ms - clock.now());
  return {
    dir,
    clock,
    store,
    at,
    verified: (card, done, pass) => {
      at(Math.min(done, pass));
      const first = done <= pass;
      const write = (isDone: boolean) =>
        isDone
          ? store.appendEvent("card.moved", { card, state: "done" })
          : store.appendEvent("pmv.verdict", { card, verdict: "PASS" });
      write(first);
      at(Math.max(done, pass));
      write(!first);
    },
    session: (id, card, start, opts = {}) => {
      store.insertSession({
        session_id: id,
        name: id,
        role: "engineer",
        card_id: card,
        project: "p",
        machine: "m",
        runtime: "claude",
        handle: id,
        cwd: "/w",
        status: "running",
        started_at: start,
        ...(opts.verifier === true ? { verifier: true } : {}),
      });
      const t = opts.tokens;
      if (t !== undefined)
        raw
          .query(
            "UPDATE sessions SET input_tokens=$i, cache_read_tokens=$r, cache_creation_tokens=$w, output_tokens=$o WHERE session_id=$id",
          )
          .run({ id, i: t[0], r: t[1], w: t[2], o: t[3] });
    },
  };
}

async function run(dir: string, argv: string[], now = iso("2026-12-10T12:00:00Z")) {
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(now),
    env: { HOME: dir },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: () => {
      throw new Error("no verify");
    },
    runner: () => {
      throw new Error("no session");
    },
    git: () => {
      throw new Error("no git");
    },
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () => "",
  };
  const code = await main(argv, deps);
  return { code, out, err };
}

type Day = {
  day: string;
  throughput: number | null;
  autonomy: number | null;
  token_efficiency: number | null;
  speed_median: number | null;
  speed_p90: number | null;
  guards: Record<string, number | null>;
};

async function top(s: Seed, days: number, end: string) {
  s.store.close();
  const r = await run(s.dir, ["metrics", "top", "--days", String(days), "--end", end, "--json"]);
  expect([r.code, r.err]).toEqual([0, ""]);
  const parsed: { days: Day[]; window: Record<string, number | null> } = JSON.parse(r.out);
  return parsed;
}

describe("devd metrics top", () => {
  test("counts cards verified Done per day; a day with no cards has no token or speed value", async () => {
    const s = seed();
    s.verified("A-1", iso("2026-12-01T09:00:00Z"), iso("2026-12-01T10:00:00Z"));
    s.verified("A-2", iso("2026-12-01T11:00:00Z"), iso("2026-12-01T12:00:00Z"));
    s.at(iso("2026-12-02T09:00:00Z"));
    s.store.appendEvent("pmv.verdict", { card: "A-3", verdict: "PASS" });
    s.store.appendEvent("card.moved", { card: "A-4", state: "done" });
    s.store.appendEvent("pmv.verdict", { card: "A-4", verdict: "FAIL" });
    s.store.appendEvent("card.parked", { card: "A-5" });
    s.verified("A-6", iso("2026-12-03T09:00:00Z"), iso("2026-12-03T10:00:00Z"));
    s.at(iso("2026-12-03T11:00:00Z"));
    s.store.appendEvent("pmv.verdict", { card: "A-6", verdict: "PASS" });
    const r = await top(s, 3, "2026-12-04");
    expect(r.days.map((d) => d.day)).toEqual(["2026-12-01", "2026-12-02", "2026-12-03"]);
    expect(r.days.map((d) => d.throughput)).toEqual([2, 0, 1]);
    expect(r.days[1]?.token_efficiency).toBeNull();
    expect(r.days[1]?.speed_median).toBeNull();
    expect(r.days[1]?.speed_p90).toBeNull();
  });

  test("a card whose first Done is 40 days before its first PASS counts once, on the PASS day", async () => {
    const s = seed();
    s.verified("B-1", iso("2026-10-22T09:00:00Z"), iso("2026-12-01T10:00:00Z"));
    s.at(iso("2026-12-01T12:00:00Z"));
    s.store.appendEvent("pmv.verdict", { card: "B-1", verdict: "PASS" });
    s.at(iso("2026-12-02T12:00:00Z"));
    s.store.appendEvent("card.moved", { card: "B-1", state: "done" });
    const r = await top(s, 2, "2026-12-03");
    expect(r.days.map((d) => d.throughput)).toEqual([1, 0]);
  });

  test("autonomy sums prompts, stops, resumes and starts by a person; 0 is a day with data", async () => {
    const s = seed();
    s.at(iso("2026-12-01T09:00:00Z"));
    s.store.appendEvent("owner_prompt", { session: "s", source: "person" });
    s.store.appendEvent("owner_prompt", { session: "s", source: "person" });
    s.store.appendEvent("session.stop-reason", { session: "s", actor: "owner", reason: "x" });
    s.store.appendEvent("session.resume", { session: "s", by: "owner" });
    s.at(iso("2026-12-02T09:00:00Z"));
    s.store.appendEvent("card.parked", { card: "C-1" });
    const r = await top(s, 3, "2026-12-04");
    expect(r.days.map((d) => d.autonomy)).toEqual([4, 0, null]);
    expect(r.window.zero_intervention_days).toBe(1);
  });

  test("speed is pick to verified Done, with the verifier session skipped and the later event dating the card", async () => {
    const s = seed();
    const done = iso("2026-12-01T20:00:00Z");
    const hours = [1, 2, 3, 4, 10];
    hours.forEach((h, i) => {
      const card = `S-${i}`;
      s.session(`e${i}`, card, done - h * H);
      // The PASS of the 10 hour card comes two hours before its Done.
      s.verified(card, done, h === 10 ? done - 2 * H : done);
    });
    s.session("v0", "S-0", done - 20 * H, { verifier: true });
    const r = await top(s, 1, "2026-12-02");
    expect([r.days[0]?.speed_median, r.days[0]?.speed_p90]).toEqual([3, 10]);
  });

  test("tokens per verified card divide all four buckets by the throughput; a window is not a mean of days", async () => {
    const s = seed();
    const d1 = iso("2026-12-01T08:00:00Z");
    const d2 = iso("2026-12-02T08:00:00Z");
    s.session("t1", "T-0", d1, { tokens: [400_000, 400_000, 100_000, 100_000] });
    s.verified("T-0", d1 + H, d1 + H);
    s.session("t2", "T-1", d2, { tokens: [10_000, 80_000, 5_000, 5_000] });
    for (let i = 1; i <= 9; i++) s.verified(`T-${i}`, d2 + H, d2 + H);
    const r = await top(s, 2, "2026-12-03");
    expect(r.days.map((d) => d.token_efficiency)).toEqual([1_000_000, 11_111]);
    expect(r.window.token_efficiency).toBe(110_000);
    expect(r.days[0]?.guards.cache_hit_rate).toBeCloseTo(0.4444, 3);
    expect(r.days[0]?.guards.replay_agreement).toBeNull();
  });

  test("two cards on a day with 1,000,000 tokens give 500,000", async () => {
    const s = seed();
    const d1 = iso("2026-12-01T08:00:00Z");
    s.session("t1", "T-0", d1, { tokens: [400_000, 400_000, 100_000, 100_000] });
    s.verified("T-0", d1 + H, d1 + H);
    s.verified("T-1", d1 + H, d1 + H);
    const r = await top(s, 1, "2026-12-02");
    expect(r.days[0]?.token_efficiency).toBe(500_000);
  });

  for (const tz of ["UTC", "Pacific/Auckland"]) {
    test(`an event at midnight counts in the new day under TZ=${tz}`, async () => {
      const before = process.env.TZ;
      process.env.TZ = tz;
      try {
        const s = seed();
        for (const { k, t } of [
          { k: "a", t: "2026-12-01T23:59:59.999Z" },
          { k: "b", t: "2026-12-02T00:00:00.000Z" },
        ]) {
          s.verified(`M-${k}`, iso(t), iso(t));
          s.at(iso(t));
          s.store.appendEvent("owner_prompt", { session: "s", source: "person" });
          s.store.appendEvent("session.stop-reason", { session: "s", actor: "owner", reason: "x" });
          s.store.appendEvent("session.resume", { session: "s", by: "owner" });
          s.store.appendEvent("session.start", { session: "s", by: "owner" });
        }
        const r = await top(s, 2, "2026-12-03");
        expect(r.days.map((d) => [d.day, d.throughput, d.autonomy])).toEqual([
          ["2026-12-01", 1, 4],
          ["2026-12-02", 1, 4],
        ]);
      } finally {
        if (before === undefined) delete process.env.TZ;
        else process.env.TZ = before;
      }
    });
  }

  test("--compare exits 0 with PASS when throughput rises and 1 with FLIP BACK when it falls", async () => {
    const s = seed();
    s.verified("P-1", iso("2026-12-01T09:00:00Z"), iso("2026-12-01T09:00:00Z"));
    s.verified("P-2", iso("2026-12-02T09:00:00Z"), iso("2026-12-02T09:00:00Z"));
    s.verified("P-3", iso("2026-12-02T10:00:00Z"), iso("2026-12-02T10:00:00Z"));
    s.store.close();
    const up = await run(s.dir, [
      "metrics",
      "top",
      "--compare",
      "2026-12-01..2026-12-01",
      "2026-12-02..2026-12-02",
    ]);
    expect([up.code, up.out.split("\n")[0]]).toEqual([0, "PASS"]);
    const down = await run(s.dir, [
      "metrics",
      "top",
      "--compare",
      "2026-12-02..2026-12-02",
      "2026-12-01..2026-12-01",
    ]);
    expect(down.code).toBe(1);
    expect(down.out).toMatch(/^FLIP BACK/);
  });
});
