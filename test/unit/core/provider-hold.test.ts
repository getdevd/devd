/** A usage limit is stored as one hold per provider, and read from every `Store` on the file. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import {
  activeHold,
  dueProbes,
  type HoldSource,
  releaseHold,
} from "../../../src/core/provider-hold.ts";
import { Store } from "../../../src/core/store.ts";
import { storeHolds } from "../../../src/gates/review/held.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T10 = Date.UTC(2026, 11, 24, 10, 0, 0);
const at = (h: number, m: number, s = 0) => Date.UTC(2026, 11, 24, h, m, s);
const claude = (time: string) => `You've hit your limit ∙ resets ${time} (UTC)`;

function world(opts: { hq?: boolean; probeMinutes?: number; path?: string } = {}) {
  const clock = new FakeClock(T10);
  const path = opts.path ?? join(tempDir(), "devd.db");
  const open = () => {
    const r = Store.open(path, clock);
    if (!r.ok) throw new Error(r.error.kind);
    return r.value;
  };
  const store = open();
  const holds = (s: Store = store, hq = opts.hq ?? false) =>
    storeHolds({ store: () => s, clock, hq, probeMinutes: opts.probeMinutes ?? 30 });
  return { clock, store, open, holds: holds(), holdsOf: holds, path };
}

const note = (w: ReturnType<typeof world>, text: string, source: HoldSource = "review") =>
  w.holds.note("claude", text, source);
const go = (w: ReturnType<typeof world>, t: number) => w.clock.advance(t - w.clock.now());
const held = (w: ReturnType<typeof world>) => activeHold(w.store, "claude", w.clock.now());

describe("a hold with a reset time", () => {
  test("is active until 60 seconds after the reset", () => {
    const w = world();
    note(w, claude("3pm"));
    const cases: [number, number, number, boolean][] = [
      [14, 59, 59, true],
      [15, 0, 59, true],
      [15, 1, 0, false],
    ];
    for (const [h, m, s, on] of cases) {
      go(w, at(h, m, s));
      expect(held(w) !== null).toBe(on);
      expect(w.holds.active("claude") !== null).toBe(on);
    }
  });

  test("keeps the stored reset when a later signal names an earlier or later one", () => {
    for (const later of ["2pm", "4pm"]) {
      const w = world();
      note(w, claude("3pm"));
      go(w, at(14, 30));
      note(w, claude(later));
      expect(held(w)?.until).toBe(at(15, 0));
      expect(w.store.eventsOfKind("provider.held")).toHaveLength(1);
    }
  });

  test("is not read a second time as the next day, and a new one follows its end", () => {
    const w = world();
    note(w, claude("3pm"));
    go(w, at(15, 0, 30));
    note(w, claude("3pm"));
    expect(held(w)?.until).toBe(at(15, 0));
    go(w, at(15, 1, 0));
    expect(held(w)).toBeNull();
    note(w, claude("3pm"));
    expect(held(w)?.until).toBe(at(15, 0) + 86_400_000);
  });
});

describe("a hold with no reset time", () => {
  test("is replaced by a signal with a known reset", () => {
    const w = world();
    note(w, "Claude usage limit reached");
    expect(held(w)).toMatchObject({ until: null, source: "review" });
    note(w, claude("3pm"));
    expect(held(w)?.until).toBe(at(15, 0));
  });

  test("is due for a probe after the interval, 30 minutes by default", () => {
    const w = world();
    note(w, "Claude usage limit reached");
    expect(held(w)?.probe_at).toBe(at(10, 30));
    go(w, at(10, 29, 59));
    expect(dueProbes(w.store, w.clock.now())).toHaveLength(0);
    go(w, at(10, 30));
    expect(dueProbes(w.store, w.clock.now())).toHaveLength(1);
  });

  test("uses tick.limit_probe_minutes", () => {
    const w = world({ probeMinutes: 5 });
    note(w, "Claude usage limit reached");
    go(w, at(10, 4, 59));
    expect(dueProbes(w.store, w.clock.now())).toHaveLength(0);
    go(w, at(10, 5));
    expect(dueProbes(w.store, w.clock.now())).toHaveLength(1);
  });

  test("is never probed when its reset is known, and a release ends it", () => {
    const w = world();
    note(w, claude("3pm"));
    go(w, at(12, 0));
    expect(dueProbes(w.store, w.clock.now())).toHaveLength(0);
    note(w, "x");
    releaseHold(w.store, "claude", "manual");
    expect(held(w)).toBeNull();
  });
});

describe("what is stored", () => {
  test("holds only a claude or codex limit text, one hold per tool", () => {
    const w = world();
    w.holds.note("vertex", "429 Too Many Requests", "review");
    w.holds.note("claude", "exit code 1", "review");
    expect(w.store.eventsOfKind("provider.held")).toHaveLength(0);
    w.holds.note(
      "codex",
      "You've hit your usage limit. try again at Dec 25th, 2026 3:05 PM.",
      "once",
    );
    expect(w.holds.active("claude")).toBeNull();
    expect(w.holds.active("codex")).toMatchObject({ source: "once" });
    expect(w.holds.active("vertex")).toBeNull();
  });

  test("cuts the limit line to 200 characters", () => {
    const w = world();
    note(w, `noise\nYou've hit your limit ${"x".repeat(400)}`);
    expect(held(w)?.text).toHaveLength(200);
    expect(held(w)?.text.startsWith("You've hit your limit")).toBe(true);
  });

  test("is read by a second Store on the same file, and a release by it ends it for the first", () => {
    const w = world();
    note(w, claude("3pm"));
    const second = w.open();
    expect(w.holdsOf(second).active("claude")?.until).toBe(at(15, 0));
    releaseHold(second, "claude", "probe-ok");
    expect(held(w)).toBeNull();
    expect(w.store.eventsOfKind("provider.released")[0]?.data).toMatchObject({
      tool: "claude",
      reason: "probe-ok",
    });
  });

  test("stores nothing with hq in the config", () => {
    const w = world({ hq: true });
    note(w, claude("3pm"));
    expect(w.store.eventsOfKind("provider.held")).toHaveLength(0);
    expect(w.holds.active("claude")).toBeNull();
  });
});

describe("tick.limit_probe_minutes", () => {
  const parse = (minutes: number) =>
    Config.safeParse({ claude_model: "m", tick: { limit_probe_minutes: minutes } }).success;
  test("is a whole number of at least 1", () => {
    expect(parse(1)).toBe(true);
    expect(parse(0)).toBe(false);
    expect(parse(1.5)).toBe(false);
  });
});
