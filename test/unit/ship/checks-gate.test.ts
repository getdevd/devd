/**
 * What `devd ship` does with the checks of the pushed commit when `ship_checks` is empty (every
 * check run and status counts) and when it names checks.
 */
import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { CHECK_WINDOW_MS } from "../../../src/ship/checks-records.ts";
import { localLedger } from "../../../src/ship/ledger.ts";
import { landPr } from "../../../src/ship/ship.ts";
import { HEAD, run, ScriptedHost, world } from "../../helpers/checks-world.ts";

const MESSAGE = "Add the greeting\n\nThe app greets the user.";

type World = Awaited<ReturnType<typeof world>>;

/** One ship call on an existing pull request. */
const ship = (w: World) => landPr(w.ctx, w.key, MESSAGE, w.host.pr);

/** The refusal code of a step, or the outcome kind. */
function verdict(step: Awaited<ReturnType<typeof ship>>): string {
  if (!step.ok) return step.error.code;
  return step.value.kind;
}

test("a failed check run refuses, merges nothing and is stored as the read", async () => {
  const w = await world();
  w.host.checks = { kind: "read", value: [run("build", 7, "failure")] };
  const res = await ship(w);
  expect(verdict(res)).toBe("check-failed");
  if (!res.ok) expect(res.error.detail).toContain("build");
  expect(w.host.merges).toBe(0);
  expect(w.events("ship.checks-read")).toEqual([
    {
      card: "A-1",
      head: HEAD,
      rule: "all-runs",
      outcome: "refused",
      results: [{ name: "build", source: "check-run", id: 7, state: "failure" }],
    },
  ]);
});

test("every result a success merges once and stores the read; a pending one waits", async () => {
  const w = await world();
  w.host.checks = {
    kind: "read",
    value: [run("build", 1, "success"), run("docs", 2, "success", "status")],
  };
  expect(verdict(await ship(w))).toBe("merged");
  expect(w.host.merges).toBe(1);
  expect(w.events("ship.checks-read")).toEqual([
    {
      card: "A-1",
      head: HEAD,
      rule: "all-runs",
      outcome: "merge",
      results: [
        { name: "build", source: "check-run", id: 1, state: "success" },
        { name: "docs", source: "status", id: 2, state: "success" },
      ],
    },
  ]);

  const p = await world();
  p.host.checks = { kind: "read", value: [run("build", 1, "success"), run("e2e", 2, "pending")] };
  expect(verdict(await ship(p))).toBe("ci-pending");
  expect(p.host.merges).toBe(0);
  expect(p.events("ship.checks-read")).toEqual([]);
});

test("an empty read waits for the window and merges at its end as `none`", async () => {
  const w = await world({ clock: new FakeClock(20_000), createdAt: 20_000 });
  const until = 20_000 + CHECK_WINDOW_MS;
  expect(verdict(await ship(w))).toBe("ci-pending");
  w.clock.advance(CHECK_WINDOW_MS - 1);
  expect(w.clock.now()).toBe(until - 1);
  expect(verdict(await ship(w))).toBe("ci-pending");
  expect(w.host.merges).toBe(0);
  w.clock.advance(1);
  expect(verdict(await ship(w))).toBe("merged");
  expect(w.host.merges).toBe(1);
  const [read] = w.events("ship.checks-read");
  expect(read).toMatchObject({ rule: "none", outcome: "merge", results: [] });
});

test("the window starts at the later of the push and the pull request", async () => {
  const cases = [
    { pushed: 1000, created: 5000, since: 5000 },
    { pushed: 9000, created: 5000, since: 9000 },
    { pushed: null, created: 5000, since: 5000 },
  ];
  for (const c of cases) {
    const clock = new FakeClock(c.pushed ?? 9000);
    const w = await world({ clock, createdAt: c.created });
    if (c.pushed !== null) {
      w.store.appendEvent("ship.pushed", { card: "A-1", commit: HEAD, branch: "b", repo: "r" });
      clock.advance(10_000);
    }
    await ship(w);
    expect(w.events("ship.checks-window")).toEqual([
      { card: "A-1", head: HEAD, since: c.since, until: c.since + CHECK_WINDOW_MS },
    ]);
  }
});

test("two calls on one head leave one window and the second uses its end", async () => {
  const clock = new FakeClock(20_000);
  const first = await world({ clock, createdAt: 20_000 });
  expect(verdict(await ship(first))).toBe("ci-pending");
  const { dbPath, root, home, host } = first;
  first.store.close();
  clock.advance(CHECK_WINDOW_MS);
  const second = await world({ clock, dbPath, root, home, host, createdAt: 99_000_000 });
  expect(verdict(await ship(second))).toBe("merged");
  expect(second.events("ship.checks-window")).toHaveLength(1);
});

test("a failure that registers inside the window refuses on the next call", async () => {
  const w = await world({ clock: new FakeClock(20_000), createdAt: 20_000 });
  expect(verdict(await ship(w))).toBe("ci-pending");
  w.clock.advance(60_000);
  w.host.checks = { kind: "read", value: [run("late", 3, "failure", "status")] };
  expect(verdict(await ship(w))).toBe("check-failed");
  expect(w.host.merges).toBe(0);
});

test("an unreadable read never merges, also long after the window", async () => {
  const w = await world({ clock: new FakeClock(20_000), createdAt: 20_000 });
  w.host.checks = { kind: "unreadable", detail: "gh: HTTP 502" };
  const res = await ship(w);
  expect(res.ok && res.value).toEqual({ kind: "ci-pending", waiting: ["checks-unreadable"] });
  w.clock.advance(CHECK_WINDOW_MS + 3_600_000);
  const late = await ship(w);
  expect(late.ok && late.value).toEqual({ kind: "ci-pending", waiting: ["checks-unreadable"] });
  expect(w.host.merges).toBe(0);
  const opening = await landPr(w.ctx, w.key, MESSAGE, null);
  expect(opening.ok && opening.value.kind).toBe("pr-open");
  expect(w.host.merges).toBe(0);
});

test("the latest result of a name in a source counts; a source that failed still fails it", async () => {
  const rerun = await world();
  rerun.host.checks = {
    kind: "read",
    value: [run("build", 1, "failure"), run("build", 2, "success")],
  };
  expect(verdict(await ship(rerun))).toBe("merged");
  expect(rerun.events("ship.checks-read")[0]).toMatchObject({
    results: [
      { name: "build", id: 1, state: "failure" },
      { name: "build", id: 2, state: "success" },
    ],
  });

  const split = await world();
  split.host.checks = {
    kind: "read",
    value: [run("build", 1, "failure"), run("build", 2, "success", "status")],
  };
  expect(verdict(await ship(split))).toBe("check-failed");
  expect(split.host.merges).toBe(0);
});

test("named checks keep the rule of the base: only the named ones count", async () => {
  const ok = await world({ config: { ship_checks: ["ci"] } });
  ok.host.checks = { kind: "read", value: [run("ci", 1, "success"), run("other", 2, "failure")] };
  expect(verdict(await ship(ok))).toBe("merged");
  expect(ok.events("ship.checks-read")[0]).toMatchObject({
    rule: "named",
    outcome: "merge",
    results: [{ name: "ci", source: "check-run", id: 1, state: "success" }],
  });

  const missing = await world({ config: { ship_checks: ["ci"] } });
  missing.host.checks = { kind: "read", value: [run("other", 2, "success")] };
  const res = await ship(missing);
  expect(res.ok && res.value).toEqual({ kind: "ci-pending", waiting: ["ci"] });
  expect(missing.host.merges).toBe(0);
});

test("a host that is not scripted opens the pull request once", async () => {
  const host = new ScriptedHost(0);
  const w = await world({ host });
  const res = await landPr(w.ctx, w.key, MESSAGE, null);
  expect(res.ok && res.value.kind).toBe("pr-open");
  expect(host.opened).toBe(1);
});

test("the end of the window is judged on the store's clock, not the caller's", async () => {
  const w = await world({
    clock: new FakeClock(20_000),
    createdAt: 20_000,
    ledger: (store) => {
      const base = localLedger(store);
      // HQ's clock is at the start of the window while this machine's clock is an hour ahead.
      return {
        ...base,
        recordChecksWindow: async (i) => {
          const res = await base.recordChecksWindow(i);
          return res.ok ? ok({ ...res.value, now: res.value.since }) : res;
        },
      };
    },
  });
  w.clock.advance(3_600_000);
  expect(verdict(await ship(w))).toBe("ci-pending");
  expect(w.host.merges).toBe(0);
});
