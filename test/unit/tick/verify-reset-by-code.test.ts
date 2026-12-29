import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const CAP =
  "devd verify: A-1: 2 failed and 1 running verifies already reach the cap of 3; rerun when they end";
const A = CardId.parse("A-1");
const B = CardId.parse("B-1");

/** Loads the rule inside the test, so a base without it fails by assertion. */
async function rule() {
  const mod = await import("../../../src/tick/verify-reset.ts").catch(() => null);
  expect(mod?.runVerifyResets).toBeDefined();
  return (
    mod?.runVerifyResets ??
    (() => {
      throw new Error("verify-reset rule is missing");
    })
  );
}

async function world() {
  const run = await rule();
  const clock = new FakeClock(10_000_000);
  const path = join(tempDir(), "devd.db");
  const open = () => {
    const s = Store.open(path, clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const store = open();
  const pass = (s: Store = store) => run({ config: {}, store: s });
  const block = (card: string, reason = CAP) =>
    store.appendEvent("card.blocked", { card, session: "s-1", reason });
  const failed = (card: CardId, n = 2) => {
    for (let i = 0; i < n; i++) {
      const a = store.admitVerify(card).admitted;
      if (a === null) throw new Error("refused");
      store.settleVerify(card, a, true);
    }
  };
  const count = (kind: string) => store.eventsOfKind(kind).length;
  const all = () => store.messagesOf(["em", "eng:A-1"]);
  return { clock, store, open, pass, block, failed, count, all };
}

describe("verify reset by code: eligibility", () => {
  test("a cap-alone block with a cause is reset once", async () => {
    const w = await world();
    const end = w.block("A-1");
    w.failed(A);
    w.store.requestVerifyReset(A, "flaky runner");
    w.pass();
    expect(w.count("verify.reset")).toBe(1);
    const e = w.store.eventsOfKind("verify.reset")[0];
    expect(e?.data).toEqual({
      card: "A-1",
      host: "hq",
      key: `A-1:${end}`,
      cause: "flaky runner",
    });
    expect(w.store.verifyBudget(A).failures).toBe(0);
  });

  test("a reason that names another blocker, no block and no cause run no reset", async () => {
    const w = await world();
    w.block("A-1", `${CAP}; also the review cap`);
    w.store.requestVerifyReset(A, "cause");
    expect(w.store.requestVerifyReset(B, "cause")).toBeNull();
    w.block("C-1");
    w.store.requestVerifyReset(CardId.parse("C-1"), null);
    w.pass();
    expect(w.count("verify.reset")).toBe(0);
  });
});

describe("verify reset by code: once", () => {
  test("two passes and two stores give one reset", async () => {
    const w = await world();
    w.block("A-1");
    w.store.requestVerifyReset(A, "c");
    const other = w.open();
    w.pass();
    w.pass(other);
    w.pass();
    other.close();
    expect(w.count("verify.reset")).toBe(1);
  });

  test("two keys for one card: one reset and one EM ask, however many passes", async () => {
    const w = await world();
    w.block("A-1");
    w.store.requestVerifyReset(A, "c1");
    w.block("A-1");
    w.store.requestVerifyReset(A, "c2");
    w.pass();
    w.pass();
    expect(w.count("verify.reset")).toBe(1);
    expect(w.count("verify.reset-ask")).toBe(1);
    const asks = w.all().filter((m) => m.type === "ask");
    expect(asks).toHaveLength(1);
    expect(asks[0]?.to_addr).toBe("em");
    expect(asks[0]?.text.startsWith("verify-reset:")).toBe(true);
  });

  test("concurrent claims of one key give one reset", async () => {
    const w = await world();
    w.block("A-1");
    w.store.requestVerifyReset(A, "c");
    const key = w.store.verifyResetRequests()[0]?.key ?? "";
    const other = w.open();
    const got = await Promise.all([
      Promise.resolve().then(() => w.store.claimVerifyReset(key, "hq")),
      Promise.resolve().then(() => other.claimVerifyReset(key, "hq")),
    ]);
    other.close();
    expect(got.filter((g) => g === "reset")).toHaveLength(1);
    expect(w.count("verify.reset")).toBe(1);
  });

  test("concurrent requests with different keys give one reset and one EM ask", async () => {
    const w = await world();
    w.block("A-1");
    w.store.requestVerifyReset(A, "c1");
    w.block("A-1");
    w.store.requestVerifyReset(A, "c2");
    const other = w.open();
    await Promise.all([
      Promise.resolve().then(() => w.pass()),
      Promise.resolve().then(() => w.pass(other)),
    ]);
    other.close();
    expect(w.count("verify.reset")).toBe(1);
    expect(w.all().filter((m) => m.type === "ask")).toHaveLength(1);
  });

  test("a prior manual reset sends a new request to the EM, not the owner", async () => {
    const w = await world();
    w.store.resetVerifyBudget(A);
    w.block("A-1");
    w.store.requestVerifyReset(A, "c");
    w.clock.advance(1000 * 60 * MIN);
    w.pass();
    w.pass();
    expect(w.count("verify.reset")).toBe(1);
    const asks = w.all().filter((m) => m.type === "ask");
    expect(asks.map((m) => m.to_addr)).toEqual(["em"]);
  });

  test("a failed transaction leaves no claim and no event", async () => {
    const w = await world();
    w.block("A-1");
    w.store.requestVerifyReset(A, "c");
    const key = w.store.verifyResetRequests()[0]?.key ?? "";
    const real = w.store.appendEvent.bind(w.store);
    w.store.appendEvent = (kind, data) => {
      if (kind === "verify.reset") throw new Error("crash");
      return real(kind, data);
    };
    expect(() => w.store.claimVerifyReset(key, "hq")).toThrow("crash");
    w.store.appendEvent = real;
    expect(w.count("verify.reset")).toBe(0);
    w.pass();
    expect(w.count("verify.reset")).toBe(1);
  });
});

describe("verify reset by code: no cause", () => {
  test("one tell asks for the cause; a later cause is reset once", async () => {
    const w = await world();
    w.block("A-1");
    w.store.requestVerifyReset(A, null);
    w.pass();
    w.pass();
    expect(w.count("verify.reset-cause-asked")).toBe(1);
    const tells = w.all().filter((m) => m.to_addr === "eng:A-1");
    expect(tells).toHaveLength(1);
    expect(w.count("verify.reset")).toBe(0);
    w.store.requestVerifyReset(A, "now known");
    w.pass();
    w.pass();
    expect(w.count("verify.reset")).toBe(1);
    expect(w.count("verify.reset-cause-asked")).toBe(1);
  });
});

describe("verify reset by code: rows", () => {
  test("a run whose process is gone ends inside the wall limit; a live one stays", async () => {
    const w = await world();
    w.failed(A, 1);
    const dead = w.store.admitVerify(A, 999_999_999).admitted;
    const live = w.store.admitVerify(A).admitted;
    expect(dead).not.toBeNull();
    expect(live).not.toBeNull();
    w.block("A-1");
    w.store.requestVerifyReset(A, "c");
    w.pass();
    const ended = w.store
      .eventsOfKind("verify.failed")
      .filter((e) => e.data.reason === "expired by reset");
    expect(ended.map((e) => e.data.admitted)).toEqual([dead]);
    expect(w.store.verifyBudget(A)).toEqual({ failures: 0, running: 1, blocked: false });
  });

  test("stale rows end, live and other-card rows stay, the count is zero", async () => {
    const w = await world();
    w.failed(A, 1);
    w.failed(B, 1);
    w.clock.advance(-20 * MIN);
    const stale = w.store.admitVerify(A, process.pid, undefined, () => false).admitted;
    const otherRun = w.store.admitVerify(B).admitted;
    w.clock.advance(20 * MIN);
    const live = w.store.admitVerify(A, process.pid, undefined, () => false).admitted;
    expect(stale).not.toBeNull();
    expect(live).not.toBeNull();
    expect(otherRun).not.toBeNull();
    w.block("A-1");
    w.store.requestVerifyReset(A, "c");
    const bBefore = w.store.verifyBudget(B);
    w.pass();
    expect(w.store.verifyBudget(A)).toEqual({ failures: 0, running: 1, blocked: false });
    expect(w.store.verifyBudget(B)).toEqual(bBefore);
    const ended = w.store
      .eventsOfKind("verify.failed")
      .filter((e) => e.data.reason === "expired by reset");
    expect(ended.map((e) => e.data.admitted)).toEqual([stale]);
  });
});
