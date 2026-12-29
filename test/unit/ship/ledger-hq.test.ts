import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import {
  HQ_OWNED,
  type PmvVerdictInput,
  type PmvVerdictRow,
  Store,
} from "../../../src/core/store.ts";
import { HqWorld, SESSION_ENV, SID, workerCall } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { makeCallerVerifier } from "../../helpers/verifier-seed.ts";

const A1 = CardId.parse("A-1");
const BUILDER = "00000000-0000-4000-8000-0000000000a1";
const VERIFIER = SID;
const AAA = "a".repeat(40);
const USAGE = { input_tokens: 1, cache_read_tokens: 3, cache_creation_tokens: 4, output_tokens: 2 };
const CARD = {
  card_id: A1,
  repo: "/r/r",
  card_class: null,
  spawn_time: 1,
  merge_time: null,
  wall_time_ms: null,
  input_tokens: 100,
  cache_read_tokens: 300,
  cache_creation_tokens: 400,
  output_tokens: 200,
};
const VERDICT: Omit<PmvVerdictRow, "at"> = {
  card_id: A1,
  commit_sha: AAA,
  verdict: "FAIL",
  criteria: "[]",
};

async function hq(caller = VERIFIER) {
  const mod = await import("../../../src/ship/ledger.ts").catch(() => null);
  expect(mod?.hqLedger).toBeDefined();
  if (mod === null) throw new Error("no ledger module");
  const world = new HqWorld(new FakeClock(1_000));
  world.store((s) => {
    s.upsertCard(CARD);
    s.insertSession({
      session_id: BUILDER,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "devd",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  });
  if (caller === VERIFIER) makeCallerVerifier(world, "A-1", AAA);
  const ledgerFor = (session: string) =>
    mod.hqLedger(
      workerCall(world, { ...SESSION_ENV, DEVD_SESSION_ID: session, DEVD_CARD: A1 }),
      world.clock,
    );
  return { world, ledger: ledgerFor(caller), buildingLedger: ledgerFor(BUILDER) };
}

describe("the HQ ledger", () => {
  test("each call runs on HQ's store", async () => {
    const { world, ledger, buildingLedger } = await hq();
    expect(await ledger.landingCommit(A1)).toEqual({ ok: true, value: null });
    expect((await buildingLedger.recordLanding(A1, AAA)).ok).toBe(true);
    expect(await ledger.landingCommit(A1)).toEqual({ ok: true, value: AAA });
    expect(world.store((s) => s.landingCommit(A1))).toBe(AAA);
    const input: Parameters<typeof ledger.recordMerge>[0] = {
      card_id: A1,
      repo: "/r/r",
      merge_time: 5_000,
      card_class: "1-3",
    };
    expect(await buildingLedger.recordMerge(input)).toEqual({ ok: true, value: true });
    expect(await buildingLedger.recordMerge({ ...input, merge_time: 9_000 })).toEqual({
      ok: true,
      value: false,
    });
    const card = await ledger.getCard(A1);
    expect(card.ok && card.value?.merge_time).toBe(5_000);
    expect((await ledger.recordPmvVerdict(VERDICT, USAGE, 1, VERIFIER)).ok).toBe(true);
    const verdict = await ledger.getPmvVerdict(A1, AAA);
    expect(verdict.ok && verdict.value?.verdict).toBe("FAIL");
  });

  test("a worker adopts a landing on HQ's store: once, and a landing of another commit is kept", async () => {
    const { world, ledger } = await hq(BUILDER);
    const input: Parameters<typeof ledger.adoptLanding>[0] = {
      card_id: A1,
      commit: AAA,
      repo: "/r/r",
      merge_time: 5_000,
      card_class: "1-3",
      connection: "one",
      project: "p",
    };
    const kinds = () =>
      world.store((s) =>
        s
          .listEvents()
          .map((e) => e.kind)
          .filter((k) => k === "card.landed" || k === "card.landing-adopted"),
      );
    expect(await ledger.adoptLanding(input)).toEqual({ ok: true, value: { commit: AAA, seq: 1 } });
    expect(await ledger.adoptLanding({ ...input, merge_time: 9_000 })).toEqual({
      ok: true,
      value: { commit: AAA, seq: 1 },
    });
    expect(world.store((s) => s.landingCommit(A1))).toBe(AAA);
    expect(world.store((s) => s.newestLanding(A1)?.repo)).toBe("/r/o/devd");
    expect(world.store((s) => s.getCard(A1))?.merge_time).toBe(5_000);
    expect(kinds()).toEqual(["card.landed", "card.landing-adopted"]);
    const other = "b".repeat(40);
    expect(await ledger.adoptLanding({ ...input, commit: other })).toEqual({
      ok: true,
      value: { commit: AAA, seq: 1 },
    });
    expect(world.store((s) => s.landingCommit(A1))).toBe(AAA);
    expect(kinds()).toEqual(["card.landed", "card.landing-adopted"]);
  });

  test("a worker sends a wait and a legacy verdict can replace it", async () => {
    const { world, ledger } = await hq();
    const raw = new Database(join(world.home, ".devd", "devd.db"));
    const waits = () => raw.query("SELECT criterion, kind, version FROM pmv_waits").all();
    const wait: NonNullable<PmvVerdictInput["waits"]>[number] = {
      criterion: 3,
      kind: "environment",
      version: "0.9.60",
    };
    expect(
      await ledger.recordPmvVerdict(
        {
          ...VERDICT,
          waits: [wait],
        },
        USAGE,
        1,
        VERIFIER,
      ),
    ).toEqual({ ok: true, value: { stored: true } });
    expect(waits()).toEqual([wait]);
    expect((await ledger.recordPmvVerdict(VERDICT, USAGE, 1, VERIFIER)).ok).toBe(true);
    expect(waits()).toEqual([]);
    raw.close();
    expect((await ledger.getPmvVerdict(A1, AAA)).ok).toBe(true);
  });

  test("a lost reply on recordPmvVerdict says it may have run, and is not sent again", async () => {
    const { world, ledger } = await hq();
    world.loseReplyIf = () => ({ kind: "unreachable", detail: "lost" });
    const res = await ledger.recordPmvVerdict(VERDICT, USAGE, 1, VERIFIER);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toContain("the HQ call failed and may have run");
    expect(world.calls).toHaveLength(1);
    expect(world.store((s) => s.getCard(A1))?.input_tokens).toBe(101);
  });

  test("HQ down on a read gives HQ down, retry", async () => {
    const { world, ledger } = await hq();
    world.failIf = () => ({ kind: "unreachable", detail: "no route" });
    const res = await ledger.getCard(A1);
    expect(!res.ok && res.error).toBe("HQ down, retry");
    expect(world.calls).toHaveLength(4);
  });
});

describe("the HQ-owned tables on a worker's store", () => {
  const open = () => {
    const res = Store.open(join(tempDir(), "d.db"), new FakeClock(1_000), { hqOwned: HQ_OWNED });
    if (!res.ok) throw new Error(res.error.kind);
    return res.value;
  };

  test("a write to ship_landings or pmv_verdicts aborts with owned by HQ", () => {
    const store = open();
    expect(() => store.recordLanding(A1, AAA)).toThrow("owned by HQ");
    expect(() => store.recordPmvVerdict(VERDICT, USAGE)).toThrow("owned by HQ");
    expect(store.landingCommit(A1)).toBeNull();
    store.close();
  });
});
