/** The spend line of the owner digest: tokens per landed card, the week share and the one warning. */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { type SessionRole, Store } from "../../../src/core/store.ts";
import { buildOwnerDigest, compareKey, requestEmDigest } from "../../../src/tick/em-digest.ts";
import { cosRig, T0 } from "../../helpers/cos-rig.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
/** A Wednesday; the UTC week began on Monday 2026-12-21. */
const NOW = Date.UTC(2026, 11, 23, 12);
const MONDAY = Date.UTC(2026, 11, 21);
const M = 1_000_000;
const QUIET: Config["em"] = { quiet_start: "10:00", quiet_end: "10:00" };

function world(usage?: Config["usage"], now = NOW) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  const clock = new FakeClock(now);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const config: Config = { em: QUIET, ...(usage === undefined ? {} : { usage }) };
  const env = { HOME: home };
  let n = 0;
  const tokens = (role: SessionRole, card: string | null, count: number, at: number) => {
    const id = `s${++n}`;
    store.insertSession({
      session_id: id,
      name: `n${n}`,
      role,
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/x",
      status: role === "em" ? "running" : "gone",
      started_at: at,
    });
    store.recordSessionUsage(id, {
      input_tokens: count,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    });
  };
  const landed = (card: string, at: number) => {
    clock.advance(at - clock.now());
    store.appendEvent("card.landed", { card });
    clock.advance(now - clock.now());
  };
  const build = (write = false) => buildOwnerDigest(store, config, env, now, { write });
  const spend = (write = false) => build(write).lines.at(-1) ?? "";
  return { store, config, env, clock, tokens, landed, build, spend, now };
}

describe("tokens per landed card", () => {
  test("every role of the last 24 hours over the distinct landed cards", () => {
    const w = world();
    w.tokens("engineer", "A-1", M, NOW - 2 * HOUR);
    w.tokens("tl", null, M, NOW - 3 * HOUR);
    w.tokens("em", null, M, NOW - 4 * HOUR);
    w.tokens("engineer", "A-2", 9 * M, NOW - 25 * HOUR);
    w.landed("A-1", NOW - HOUR);
    w.landed("A-2", NOW - 2 * HOUR);
    expect(w.spend().endsWith("; 1,500,000 tokens per landed card (24 h)")).toBe(true);
    w.landed("A-1", NOW - 30 * 60_000);
    expect(w.spend().endsWith("; 1,500,000 tokens per landed card (24 h)")).toBe(true);
  });

  test("an Engineer that started before the window counts its turns of the window", () => {
    const w = world();
    w.store.insertSession({
      session_id: "long",
      name: "long",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "long",
      cwd: "/x",
      status: "running",
      started_at: NOW - 30 * HOUR,
    });
    const turn = (id: string, at: number, count: number) => ({
      id,
      model: "m",
      tool: "claude",
      cli_version: "1",
      at,
      usage: {
        input_tokens: count,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        output_tokens: 0,
      },
    });
    w.store.recordSegmentMessages("long", [
      turn("old", NOW - 29 * HOUR, 9 * M),
      turn("new", NOW - 2 * HOUR, 3 * M),
    ]);
    w.landed("A-1", NOW - HOUR);
    expect(w.spend().endsWith("; 3,000,000 tokens per landed card (24 h)")).toBe(true);
  });

  test("on a Monday the tokens of the Sunday before still count", () => {
    const now = MONDAY + 6 * HOUR;
    const w = world(undefined, now);
    w.tokens("engineer", "A-1", 2 * M, MONDAY - 4 * HOUR);
    w.tokens("tl", null, M, now - HOUR);
    w.landed("A-1", now - HOUR);
    expect(w.spend().endsWith("; 3,000,000 tokens per landed card (24 h)")).toBe(true);
  });

  test("with no landed card the line says so", () => {
    const w = world();
    w.tokens("engineer", "A-1", M, NOW - HOUR);
    expect(w.spend().endsWith("; no card landed (24 h)")).toBe(true);
  });
});

describe("the share of the weekly limit", () => {
  test("shown with a limit, left out without one", () => {
    const w = world({ weekly_limit: 10 * M });
    w.tokens("engineer", "A-1", 4 * M, NOW - HOUR);
    expect(w.spend().endsWith("; week 40 % of limit")).toBe(true);
    const none = world();
    none.tokens("engineer", "A-1", 4 * M, NOW - HOUR);
    expect(none.spend()).not.toContain("week");
  });

  test("above the warn level, 80 % by default and as configured", () => {
    const w = world({ weekly_limit: 10 * M });
    w.tokens("engineer", "A-1", 8.5 * M, NOW - HOUR);
    expect(w.spend().endsWith("; week 85 % of limit, above the 80 % warning")).toBe(true);
    const own = world({ weekly_limit: 10 * M, warn_percent: 90 });
    own.tokens("engineer", "A-1", 8.5 * M, NOW - HOUR);
    expect(own.spend().endsWith("; week 85 % of limit")).toBe(true);
  });
});

describe("the warning is sent once a week", () => {
  function above() {
    const w = world({ weekly_limit: 10 * M });
    w.tokens("engineer", "A-1", 8.5 * M, NOW - HOUR);
    w.store.appendEvent("digest.sent", { lines: w.build().lines });
    return w;
  }

  test("a due warning is a change, and building records nothing", () => {
    const w = above();
    const kinds = () => w.store.eventsOfKind("usage.warned", "digest.sent").length;
    const before = kinds();
    expect(w.build(true).changed).toBe(true);
    expect(w.build(true).usage.warn_due).toBe(true);
    expect(kinds()).toBe(before);
  });

  test("requestEmDigest records usage.warned beside digest.sent, once", () => {
    const w = above();
    w.tokens("em", null, 0, NOW - 10 * HOUR);
    expect(requestEmDigest(w.store, w.config, NOW, w.env)).not.toBeNull();
    const warned = w.store.eventsOfKind("usage.warned");
    expect(warned.map((e) => e.data.week_start)).toEqual([MONDAY]);
    expect(w.build().changed).toBe(false);
  });

  test("a failed write records neither, and the next build warns again", () => {
    const w = above();
    w.tokens("em", null, 0, NOW - 10 * HOUR);
    const real = w.store.appendEvent.bind(w.store);
    w.store.appendEvent = (kind, data) => {
      if (kind === "digest.sent") throw new Error("disk full");
      return real(kind, data);
    };
    expect(() => requestEmDigest(w.store, w.config, NOW, w.env)).toThrow();
    w.store.appendEvent = real;
    expect(w.store.eventsOfKind("usage.warned")).toHaveLength(0);
    expect(w.build().changed).toBe(true);
  });

  test("the next UTC week warns again", () => {
    const w = above();
    w.store.appendEvent("usage.warned", { week_start: MONDAY });
    expect(w.build().changed).toBe(false);
    const next = world({ weekly_limit: 10 * M }, NOW + 7 * 24 * HOUR);
    next.tokens("engineer", "A-1", 8.5 * M, NOW + 7 * 24 * HOUR - HOUR);
    next.store.appendEvent("usage.warned", { week_start: MONDAY });
    expect(next.build()).toMatchObject({ usage: { warn_due: true } });
  });
});

test("the chief of staff loop records usage.warned beside digest.sent", async () => {
  const r = cosRig({ usage: { weekly_limit: 10 * M } });
  r.addEm();
  r.store.insertSession({
    session_id: "eng",
    name: "eng",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: "/x",
    status: "gone",
    started_at: T0 - HOUR,
  });
  r.store.recordSessionUsage("eng", {
    input_tokens: 9 * M,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
  });
  await r.pass();
  expect(r.store.eventsOfKind("digest.sent")).toHaveLength(1);
  expect(r.store.eventsOfKind("usage.warned")).toHaveLength(1);
});

test("the change test drops the token and percent figures", () => {
  const a = "Spend today: 1.00 USD; 1,500,000 tokens per landed card (24 h); week 40 % of limit";
  const b = "Spend today: 1.00 USD; 1,700,000 tokens per landed card (24 h); week 41 % of limit";
  expect(compareKey(a)).toBe(compareKey(b));
  const withModel = (t: string) => `Spend today: 1.00 USD; no price for x/y (5k tokens)${t}`;
  expect(compareKey(withModel("; 1,000 tokens per landed card (24 h)"))).toBe(
    compareKey(withModel("; 2,000 tokens per landed card (24 h)")),
  );
});
