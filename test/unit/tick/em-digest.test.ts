import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SEC = 1000;
const HOUR = 3600 * SEC;
const LITERAL = "digest: placeholder";
const BLOCK =
  "FYI: Digest 01:00 UTC — nothing needs you.\nMoved: nothing.\nStuck: nothing.\nYou: nothing.\nSpend today: 0.00 USD; no card landed (24 h)";

async function load() {
  const mod = await import("../../../src/tick/em-digest.ts").catch(() => null);
  expect(mod?.requestEmDigest).toBeDefined();
  if (mod === null) throw new Error("src/tick/em-digest.ts is missing");
  return mod;
}

function world(em: "running" | "gone" | "none" = "running") {
  const clock = new FakeClock(0);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  if (em !== "none")
    store.insertSession({
      session_id: "em1",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: em,
      started_at: 0,
    });
  /** Stores a digest as if sent at `at`; acked or not. */
  const digest = (at: number, acked: boolean) => {
    clock.advance(at - clock.now());
    const id = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tick",
      to: "em",
      text: LITERAL,
    });
    if (acked) store.ackMessages([id], ["em"]);
    return id;
  };
  const digests = () =>
    store.messagesOf(["em"]).filter((m) => m.from_addr === "tick" && m.text.startsWith("digest:"));
  return { store, clock, digest, digests };
}

/** Equal ends: no quiet hours, so the fake clock near 00:00 UTC does not hold a digest. */
const CONFIG: Config = { em: { quiet_start: "10:00", quiet_end: "10:00" } };
const EVERY_120: Config = {
  em: { digest_interval_seconds: 120, quiet_start: "10:00", quiet_end: "10:00" },
};

describe("requestEmDigest", () => {
  test("DIGEST_TEXT tells the model to send the block as it is", async () => {
    const { DIGEST_TEXT } = await load();
    expect(DIGEST_TEXT).toContain("send the block below");
    expect(DIGEST_TEXT).not.toContain("run devd digest");
  });

  test("with no digest yet, one is due 3600 s after the EM started", async () => {
    const { requestEmDigest } = await load();
    const w = world();
    expect(requestEmDigest(w.store, CONFIG, 3599 * SEC)).toBeNull();
    expect(w.digests()).toHaveLength(0);
    const id = requestEmDigest(w.store, CONFIG, 3600 * SEC);
    expect(id).not.toBeNull();
    const rows = w.digests();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, type: "message", from_addr: "tick", to_addr: "em" });
    expect(rows[0]?.text).toBe(`${(await load()).DIGEST_TEXT}\n${BLOCK}`);
  });

  test("after an acked digest the interval counts from it", async () => {
    const { requestEmDigest } = await load();
    const w = world();
    w.digest(0, true);
    expect(requestEmDigest(w.store, CONFIG, 3599 * SEC)).toBeNull();
    expect(requestEmDigest(w.store, CONFIG, 3600 * SEC)).not.toBeNull();
  });

  test("an unacked digest blocks for 24 hours", async () => {
    const { requestEmDigest } = await load();
    const w = world();
    w.digest(0, false);
    expect(requestEmDigest(w.store, CONFIG, 3600 * SEC)).toBeNull();
    expect(requestEmDigest(w.store, CONFIG, 24 * HOUR - SEC)).toBeNull();
    expect(requestEmDigest(w.store, CONFIG, 24 * HOUR)).not.toBeNull();
  });

  test("the configured interval is used", async () => {
    const { requestEmDigest } = await load();
    const w = world();
    w.digest(0, true);
    expect(requestEmDigest(w.store, EVERY_120, 119 * SEC)).toBeNull();
    expect(requestEmDigest(w.store, EVERY_120, 120 * SEC)).not.toBeNull();
  });

  test.each<"none" | "gone">(["none", "gone"])("with EM state %s nothing is stored", async (em) => {
    const { requestEmDigest } = await load();
    const w = world(em);
    expect(requestEmDigest(w.store, CONFIG, 10 * HOUR)).toBeNull();
    expect(w.digests()).toHaveLength(0);
  });

  test("the latest digest sets the time", async () => {
    const { requestEmDigest } = await load();
    const w = world();
    w.digest(0, true);
    w.digest(3000 * SEC, true);
    expect(requestEmDigest(w.store, CONFIG, 3600 * SEC)).toBeNull();
    expect(requestEmDigest(w.store, CONFIG, 6600 * SEC)).not.toBeNull();
  });

  test("other messages neither reset nor block a due digest", async () => {
    const { requestEmDigest } = await load();
    const w = world();
    w.clock.advance(3599 * SEC);
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tick",
      to: "em",
      text: "em-wake: check",
    });
    w.store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em",
      text: "hello",
    });
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tick",
      to: "em",
      text: "digest-later: x",
    });
    expect(requestEmDigest(w.store, CONFIG, 3600 * SEC)).not.toBeNull();
    expect(w.digests()).toHaveLength(1);
  });
});

describe("requestEmDigest in quiet hours", () => {
  const AT = (h: number, m = 0) => (h * 60 + m) * 60 * SEC;
  const DAY = 24 * HOUR;
  const stored = async (config: Config, now: number, due = true) => {
    const { requestEmDigest } = await load();
    const w = world();
    if (!due) w.digest(now - 10 * 60 * SEC, true);
    requestEmDigest(w.store, config, now);
    return w.digests().length - (due ? 0 : 1);
  };

  test("stores nothing at 22:00 and 07:59, one at 08:00", async () => {
    expect(await stored({}, DAY + AT(22))).toBe(0);
    expect(await stored({}, 2 * DAY + AT(7, 59))).toBe(0);
    expect(await stored({}, 2 * DAY + AT(8))).toBe(1);
  });

  test("equal ends: stored at 23:00", async () => {
    expect(await stored(CONFIG, DAY + AT(23))).toBe(1);
  });

  test("Asia/Kolkata: nothing at 22:30 local, one at 08:00 local", async () => {
    const c: Config = { em: { timezone: "Asia/Kolkata" } };
    expect(await stored(c, DAY + AT(17))).toBe(0);
    expect(await stored(c, 2 * DAY + AT(2, 30))).toBe(1);
  });

  test("a custom window", async () => {
    const c: Config = { em: { quiet_start: "09:00", quiet_end: "17:00" } };
    expect(await stored(c, DAY + AT(12))).toBe(0);
    expect(await stored(c, DAY + AT(17))).toBe(1);
  });

  test("a digest that is not due is not created when quiet hours end", async () => {
    expect(await stored({}, DAY + AT(8), false)).toBe(0);
    expect(await stored({}, DAY + AT(12), false)).toBe(0);
  });
});

describe("requestEmDigest sends only a digest that changed", () => {
  const send = async (w: ReturnType<typeof world>, at: number) => {
    const { requestEmDigest } = await load();
    w.clock.advance(at - w.clock.now());
    const id = requestEmDigest(w.store, CONFIG, at);
    if (id !== null) w.store.ackMessages([id], ["em"]);
    return id;
  };
  const need = (w: ReturnType<typeof world>, what: string) =>
    addOwnerNeed(w.store, {
      card: "AGX-1",
      what,
      env: null,
      machine: "hq",
      project: "p",
      by: "eng",
      kind: "decision",
    });

  test("the same state at a later time adds no message", async () => {
    const w = world();
    need(w, "a key");
    expect(await send(w, 2 * HOUR)).not.toBeNull();
    expect(await send(w, 4 * HOUR)).toBeNull();
    expect(w.digests()).toHaveLength(1);
  });

  test("one more open owner need adds exactly one message", async () => {
    const w = world();
    const id = need(w, "a key");
    expect(await send(w, 2 * HOUR)).not.toBeNull();
    expect(id).toBeGreaterThan(0);
    need(w, "a second need");
    expect(await send(w, 4 * HOUR)).not.toBeNull();
    expect(await send(w, 6 * HOUR)).toBeNull();
    expect(w.digests()).toHaveLength(2);
  });
});

describe("the digest change test reads the spend line without its token count", async () => {
  const { spendRig, SPEND_NOW: NOW } = await import("../../helpers/spend-rig.ts");
  const Q: Config = { em: { quiet_start: "10:00", quiet_end: "10:00" } };

  /** A rig with an EM session and a digest sent from the current state. */
  async function sent() {
    const { buildOwnerDigest } = await load();
    const r = spendRig(Q);
    r.session("em", "em", null);
    const eng = r.session("eng:C-1", "engineer", "C-1");
    const build = () => buildOwnerDigest(r.store, Q, { HOME: r.home }, NOW, { write: false });
    return { r, eng, build };
  }
  const markSent = (s: Awaited<ReturnType<typeof sent>>) =>
    s.r.store.appendEvent("digest.sent", { lines: s.build().lines });

  test("token count: more unpriced tokens alone is no change", async () => {
    const { requestEmDigest } = await load();
    const s = await sent();
    s.r.turnOf(s.eng, "unpriced-a", 1);
    markSent(s);
    const before = s.build().lines.at(-1);
    s.r.turnOf(s.eng, "unpriced-a", 5);
    expect(s.build().lines.at(-1)).not.toBe(before);
    expect(s.build().changed).toBe(false);
    expect(requestEmDigest(s.r.store, Q, NOW, { HOME: s.r.home })).toBeNull();
  });

  test("spend change: a new USD total or a new unpriced model is a change", async () => {
    const s = await sent();
    s.r.turnOf(s.eng, "unpriced-a", 1);
    markSent(s);
    s.r.turnOf(s.eng, "unpriced-b", 1);
    expect(s.build().changed).toBe(true);
    markSent(s);
    expect(s.build().changed).toBe(false);
    s.r.turnOf(s.eng, "m-hi", 1);
    expect(s.build().changed).toBe(true);
  });

  test("crossing counts: unpriced models that swap order by count are no change", async () => {
    const s = await sent();
    s.r.turnOf(s.eng, "unpriced-a", 5);
    s.r.turnOf(s.eng, "unpriced-b", 1);
    markSent(s);
    s.r.turnOf(s.eng, "unpriced-b", 9);
    const line = s.build().lines.at(-1) ?? "";
    expect(line.indexOf("unpriced-b")).toBeLessThan(line.indexOf("unpriced-a"));
    expect(s.build().changed).toBe(false);
  });
});
