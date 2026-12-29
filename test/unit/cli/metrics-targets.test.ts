/** `devd metrics targets <card>`: the Targets section of a card, computed from the store. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.parse("2026-12-09T12:00:00Z");
const DAY = 86_400_000;
const CARD = "MOX-3165";
const STANDING =
  "- Messages that standing sessions handle per week | metric: standing_messages | limit: at most 500 | window: 7d";
const TRACKED =
  "- Requests raised to the owner | metric: owner_requests | limit: none | window: 7d";

const connection = {
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: "DEVD_TEST_KEY",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

function world(config: object = {}) {
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "done", name: "Done" },
  ]);
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: { one: connection },
      projects: { p: { repo: "/r/o/one", connection: "one" } },
      ...config,
    }),
  );
  const clock = new FakeClock(NOW);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const cache = (id: string) =>
    store.upsertTrackerCard({
      connection: "one",
      linear_id: LinearId.parse(id),
      title: "t",
      state_id: "todo",
      state_name: "Todo",
      url: "u",
      refreshed_at: 1,
    });
  cache(CARD);
  const card = (lines: readonly string[], id = CARD) =>
    fake.put(
      id,
      "Todo",
      "parent",
      `Intro.\n\n## Targets\n\n${lines.join("\n")}\n\n## Other\n- x | y\n`,
    );
  const at = (ms: number, f: () => void) => {
    const was = clock.now();
    clock.advance(ms - was);
    f();
    clock.advance(was - ms);
  };
  let made = 0;
  const msg = (to: string, ago: number, from = "tick", kind?: "digest-due") =>
    at(NOW - ago, () =>
      kind === undefined
        ? store.addMessage({ kind: "session-tell", type: "message", from, to, text: `m${++made}` })
        : store.addDevdMessage({ type: "message", from, to, text: "m", kind }),
    );
  const event = (kind: string, ago: number, data: Record<string, string | number>) =>
    at(NOW - ago, () => store.appendEvent(kind, data));
  async function runMain(argv: readonly string[], tracker = fakeFactory({ one: fake }).factory) {
    let out = "";
    let err = "";
    store.close();
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY: "k" },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker,
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: () => async () => ({ ok: true, value: { exitCode: 0, stdout: "", stderr: "" } }),
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const code = await main([...argv], deps);
    return { code, out, err };
  }
  const run = (args: readonly string[]) => runMain(["metrics", "targets", ...args]);
  return { fake, store, card, msg, event, run, runMain, cache, at, home, dbPath, clock };
}

describe("metrics targets", () => {
  test("counts messages to em, ops and tl:* in the window and is met", async () => {
    const w = world();
    w.card([STANDING]);
    w.msg("em", DAY);
    w.msg("em", 2 * DAY, "owner", undefined);
    w.msg("ops", DAY);
    for (let i = 0; i < 3; i++) w.msg("tl:alpha", DAY);
    for (let i = 0; i < 4; i++) w.msg("eng:X-1", DAY);
    w.msg("owner", DAY);
    w.msg("1111-session", DAY);
    w.msg("em", 8 * DAY);
    const r = await w.run([CARD]);
    expect(r.out).toBe(
      "Messages that standing sessions handle per week: 6, limit at most 500, window 7d, met\n",
    );
    expect(r.code).toBe(0);
  });

  test("a count over the limit is not met", async () => {
    const w = world();
    w.card([STANDING]);
    for (let i = 0; i < 501; i++) w.msg("em", DAY);
    const r = await w.run([CARD]);
    expect(r.out.endsWith("not met\n")).toBe(true);
    expect(r.code).toBe(1);
  });

  test("an empty store is unmeasurable", async () => {
    const w = world();
    w.card([STANDING]);
    const r = await w.run([CARD]);
    expect(r.out).toBe(
      "Messages that standing sessions handle per week: unmeasurable (no data in the window), limit at most 500, window 7d\n",
    );
    expect(r.code).toBe(1);
  });

  test("owner_window_other_senders needs the operator and skips the chief of staff", async () => {
    const line =
      "- Messages in the owner's window that the chief of staff did not write | metric: owner_window_other_senders | limit: at most 0 | window: 1d";
    const w = world({ operator: { enabled: true } });
    w.store.insertSession({
      session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      name: "em",
      role: "em",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: "x",
    });
    w.card([line]);
    for (let i = 0; i < 2; i++) w.msg("owner", 1000, "em");
    w.msg("owner", 1000, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    for (let i = 0; i < 3; i++) w.msg("owner", 1000, "tick");
    w.msg("owner", 1000, "owner");
    for (let i = 0; i < 2; i++) w.msg("em", 1000, "tick");
    const r = await w.run([CARD]);
    expect(r.out).toBe(
      "Messages in the owner's window that the chief of staff did not write: 4, limit at most 0, window 1d, not met\n",
    );
    expect(r.code).toBe(1);
  });

  test("owner_window_other_senders is unmeasurable with the operator off", async () => {
    const w = world();
    w.card([
      "- Other senders | metric: owner_window_other_senders | limit: at most 0 | window: 1d",
    ]);
    w.msg("owner", 1000, "tick");
    const r = await w.run([CARD]);
    expect(r.out).toContain("unmeasurable (no chief of staff");
    expect(r.code).toBe(1);
  });

  test("a request with no cause makes the repeat-cause target unmeasurable", async () => {
    const w = world();
    w.card(["- Repeat | metric: owner_requests_repeat_cause | limit: at most 0 | window: 7d"]);
    w.event("owner_need.added", DAY, { card: "A-1", kind: "credential", resource: "k" });
    w.event("owner_need.added", DAY, { card: "A-2", resource: "k" });
    const r = await w.run([CARD]);
    expect(r.out).toContain("unmeasurable (1 of 2 requests have no card or cause)");
    expect(r.code).toBe(1);
  });

  test("too few landed fixes make the fixes target unmeasurable", async () => {
    const w = world();
    w.card(["- Fixes | metric: fixes_not_reopened | limit: at least 80% | window: 28d"]);
    const r = await w.run([CARD]);
    expect(r.out).toContain("unmeasurable (0 fixes landed 14 to 28 days ago; 10 are needed)");
    expect(r.code).toBe(1);
  });

  test("cards landed counts cards moved to done, once each", async () => {
    const w = world();
    w.card(["- Cards landed per week | metric: cards_finished | limit: at least 2 | window: 7d"]);
    w.event("card.moved", DAY, { card: "A", state: "done" });
    w.event("card.moved", DAY, { card: "A", state: "done" });
    w.event("card.moved", DAY, { card: "B", state: "done" });
    for (const c of ["A", "B", "C"]) w.event("card.landed", DAY, { card: c });
    const r = await w.run([CARD]);
    expect(r.out).toBe("Cards landed per week: 2, limit at least 2, window 7d, met\n");
    expect(r.code).toBe(0);
  });

  test("a tracked line prints its value and leaves the exit code", async () => {
    const w = world();
    w.card([STANDING, TRACKED]);
    w.msg("em", DAY);
    for (let i = 0; i < 16; i++)
      w.event("owner_need.added", DAY, { card: `A-${i}`, kind: "k", resource: `r${i}` });
    const r = await w.run([CARD]);
    expect(r.out.split("\n")[1]).toBe(
      "Requests raised to the owner: 16, no limit, window 7d, tracked",
    );
    expect(r.code).toBe(0);
    const bad = world();
    bad.card([STANDING, TRACKED.replace("owner_requests", "owner_requests_lost")]);
    bad.msg("em", DAY);
    const b = await bad.run([CARD]);
    expect(b.out.split("\n")[1]).toBe(
      "Requests raised to the owner: unmeasurable (no metric named owner_requests_lost), no limit, window 7d",
    );
    expect(b.code).toBe(0);
  });

  test("tracked lines only do not pass", async () => {
    const w = world();
    w.card([TRACKED]);
    const r = await w.run([CARD]);
    expect(r.out).toContain("tracked");
    expect(r.err).toContain(`${CARD} has no target with a limit`);
    expect(r.code).toBe(1);
  });

  test("an unknown metric is unmeasurable and the others still print", async () => {
    const w = world();
    w.card(["- Lost | metric: owner_requests_lost | limit: at most 0 | window: 7d", STANDING]);
    w.msg("em", DAY);
    const r = await w.run([CARD]);
    expect(r.out).toContain(
      "Lost: unmeasurable (no metric named owner_requests_lost), limit at most 0, window 7d\n",
    );
    expect(r.out).toContain("Messages that standing sessions handle per week: 1,");
    expect(r.code).toBe(1);
  });

  test("a line that cannot be read exits 1, also with limit none", async () => {
    for (const line of [
      "- A | metric: standing_messages | window: 7d",
      "- A | metric: standing_messages | limit: at most 5 | window: soon",
      "- A | metric: standing_messages | limit: none | window: soon",
      "- A | metric: standing_messages | limit: none extra | window: 7d",
      "- A | metric: standing_messages | limit: at most 5% | window: 7d",
    ]) {
      const w = world();
      w.card([STANDING, line]);
      w.msg("em", DAY);
      const r = await w.run([CARD]);
      expect(r.out).toContain("unmeasurable (cannot read the target line:");
      expect(r.code).toBe(1);
    }
  });

  test("a card with no target line, or none in the section, never passes", async () => {
    const w = world();
    w.fake.put(CARD, "Todo", "p", "Targets in prose only.");
    const none = await w.run([CARD]);
    expect(none.err).toContain(`${CARD} has no target with a limit`);
    expect(none.code).toBe(1);
    w.card(["Keep the count low."]);
    const prose = await w.run([CARD]);
    expect(prose.err).toContain(`${CARD} has no target with a limit`);
    expect(prose.code).toBe(1);
  });

  test("an unreadable card names the card and the cause, with no request", async () => {
    const w = world();
    const missing = await w.run(["MOX-9999"]);
    expect(missing.err).toContain("MOX-9999: not in the tracker cache; pass --project");
    expect(missing.code).toBe(1);
    const w2 = world();
    w2.cache("MOX-9998");
    const refused = await w2.run(["MOX-9998"]);
    expect(refused.err).toContain("MOX-9998");
    expect(refused.code).toBe(1);
  });

  test("a row whose connection no project uses is refused", async () => {
    const w = world();
    w.store.upsertTrackerCard({
      connection: "other",
      linear_id: LinearId.parse("MOX-5"),
      title: "t",
      state_id: "x",
      state_name: "X",
      url: "u",
      refreshed_at: 1,
    });
    const r = await w.run(["MOX-5"]);
    expect(r.err).toContain("MOX-5: no project uses connection other");
    expect(w.fake.calls.length).toBe(0);
    expect(r.code).toBe(1);
  });

  test("it writes nothing", async () => {
    const w = world();
    w.card([STANDING]);
    w.msg("em", DAY);
    const before = w.store.maxMessageId();
    const events = w.store.eventsOfKind().length;
    const r = await w.run([CARD]);
    expect(r.code).toBe(0);
    const opened = Store.open(w.dbPath, w.clock);
    if (!opened.ok) throw new Error("store");
    expect(opened.value.maxMessageId()).toBe(before);
    expect(opened.value.eventsOfKind().length).toBe(events);
    expect(w.fake.calls.every((c) => c.op === "card")).toBe(true);
    opened.value.close();
  });

  test("--json holds all_met, true exactly when the exit code is 0", async () => {
    const w = world();
    w.card([STANDING, TRACKED]);
    w.msg("em", DAY);
    const r = await w.run([CARD, "--json"]);
    expect(r.out.startsWith("{")).toBe(true);
    const j = JSON.parse(r.out);
    expect(j.card).toBe(CARD);
    expect(j.all_met).toBe(true);
    expect(r.code).toBe(0);
    expect(j.targets[1]).toMatchObject({ limit: null, status: "tracked", reason: null });
    expect(j.targets[0]).toMatchObject({
      name: "Messages that standing sessions handle per week",
      metric: "standing_messages",
      value: 1,
      limit: "at most 500",
      window_days: 7,
      status: "met",
    });
    const bad = world();
    bad.card([STANDING.replace("500", "0")]);
    bad.msg("em", DAY);
    const b = await bad.run([CARD, "--json"]);
    expect(b.out.startsWith("{")).toBe(true);
    expect(JSON.parse(b.out).all_met).toBe(false);
    expect(b.code).toBe(1);
  });

  test("owner_requests equals the number devd gap measures prints", async () => {
    const w = world();
    w.card([TRACKED]);
    for (let i = 0; i < 3; i++)
      w.event("owner_need.added", DAY, { card: `A-${i}`, kind: "k", resource: `r${i}` });
    const targets = await w.run([CARD]);
    const gap = await w.runMain(["gap", "measures", "--days", "7"]);
    const fromGap = /in 7 days: (\d+)/.exec(gap.out)?.[1];
    expect(fromGap).toBe("3");
    expect(targets.out).toBe(
      `Requests raised to the owner: ${fromGap}, no limit, window 7d, tracked\n`,
    );
  });

  test("a message stamped at the read time is outside the window", async () => {
    const w = world();
    w.card([STANDING]);
    w.msg("em", DAY);
    w.msg("em", 0);
    const r = await w.run([CARD]);
    expect(r.out).toContain("Messages that standing sessions handle per week: 1,");
  });
});

describe("owner_messages", () => {
  const LINE = "- Owner messages | metric: owner_messages | limit: at most 30 | window: 1d";
  const seed = (w: ReturnType<typeof world>) => {
    for (let i = 0; i < 2; i++) w.msg("em", 1000, "owner");
    for (let i = 0; i < 2; i++)
      w.event("owner_prompt", 1000, { session: "s", role: "em", source: "person" });
    w.event("session.owner-prompt", 1000, { session: "s", role: "engineer", source: "person" });
  };

  test("counts sent messages and typed prompts", async () => {
    const w = world();
    w.card([LINE]);
    seed(w);
    const r = await w.run([CARD]);
    expect(r.out).toBe("Owner messages: 5, limit at most 30, window 1d, met\n");
  });

  test("a prompt recorded before the split makes the window unmeasurable", async () => {
    const w = world();
    w.card([LINE]);
    seed(w);
    w.event("owner_prompt", 1000, { session: "s", role: "em" });
    const r = await w.run([CARD]);
    expect(r.out).toContain(
      "unmeasurable (the window holds prompts recorded before typed and delivered prompts were told apart)",
    );
    expect(r.code).toBe(1);
  });

  test("a window with no record is unmeasurable", async () => {
    const w = world();
    w.card([LINE]);
    const r = await w.run([CARD]);
    expect(r.out).toContain("unmeasurable (no data in the window)");
    expect(r.code).toBe(1);
  });
});
