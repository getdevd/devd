import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { hqCallFor, hqStore } from "../../../src/cli/hq-call.ts";
import { HQ_OPS } from "../../../src/cli/hq-ops.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { callerOf } from "../../../src/messages/address.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import {
  depsFor,
  HQ_SSH,
  HqWorld,
  homeWith,
  run,
  SESSION_ENV,
  SID,
} from "../../helpers/hq-world.ts";
import { removeTempDirs } from "../../helpers/tmp.ts";
import { makeCallerVerifier } from "../../helpers/verifier-seed.ts";

afterEach(removeTempDirs);
const card = CardId.parse(SESSION_ENV.DEVD_CARD);
const sha = "a".repeat(40);
const usage = { input_tokens: 1, cache_read_tokens: 3, cache_creation_tokens: 4, output_tokens: 2 };
const inputs = {
  recordMerge: { card_id: card, repo: "/r/fixture", merge_time: 5000, card_class: "1-3" },
  recordLanding: { card_id: card, commit: sha },
  recordPmvVerdict: {
    row: { card_id: card, commit_sha: sha, verdict: "FAIL", criteria: "[]" },
    usage,
    verifier: SID,
  },
};
type Op = keyof typeof inputs;
const ops: Op[] = ["recordMerge", "recordLanding", "recordPmvVerdict"];
const callerCases: [string, Record<string, string>][] = [
  ["manual", {}],
  ["session", SESSION_ENV],
  ["missing", { ...SESSION_ENV, DEVD_SESSION_SECRET: "" }],
];
function setup(env: Record<string, string>, op?: Op) {
  const clock = new FakeClock(1000);
  const world = new HqWorld(clock, HQ_OPS);
  world.store((s) => {
    s.setSessionSecretHash(SID, hashSessionSecret(SESSION_ENV.DEVD_SESSION_SECRET));
    s.upsertCard({
      card_id: card,
      repo: "/r/fixture",
      card_class: null,
      spawn_time: 1,
      merge_time: null,
      wall_time_ms: null,
      input_tokens: 100,
      cache_read_tokens: 300,
      cache_creation_tokens: 400,
      output_tokens: 200,
    });
  });
  if (op === "recordPmvVerdict") makeCallerVerifier(world, card, sha);
  const call = hqCallFor(
    depsFor(
      { home: homeWith({ hq: HQ_SSH }), clock, env, transport: world },
      () => {},
      () => {},
    ),
  );
  if (call === null) throw new Error("fixture configuration rejected");
  return { world, clock, call };
}
function snapshot(world: HqWorld) {
  const db = new Database(join(world.home, ".devd", "devd.db"), { readonly: true });
  try {
    const count = (table: string) =>
      z.object({ n: z.number() }).parse(db.query(`SELECT count(*) AS n FROM ${table}`).get()).n;
    return {
      card: world.store((s) => s.getCard(card)),
      landing: world.store((s) => s.landingCommit(card)),
      verdict: world.store((s) => s.getPmvVerdict(card, sha)),
      events: world.store((s) => s.eventsOfKind("pmv.verdict").length),
      cards: count("cards"),
      landings: count("ship_landings"),
      verdicts: count("pmv_verdicts"),
    };
  } finally {
    db.close();
  }
}

/** What each op answers on success; an op not listed answers null. */
const OK_VALUE: Record<string, unknown> = { recordMerge: true, recordPmvVerdict: { stored: true } };

function evidence(value: unknown): void {
  if (process.env.DEVD_FIXTURE_EVIDENCE === "1") console.log(`EVIDENCE ${JSON.stringify(value)}`);
}

function calls(world: HqWorld): string[] {
  return world.calls.map((call) => call.argv[call.argv.indexOf("hq-store") + 1] ?? "unknown");
}

describe("HQ caller and retry fixture", () => {
  for (const [name, env] of callerCases) {
    test(`${name}: ping and caller identity`, async () => {
      const f = setup(env);
      const caller = f.world.store((s) => callerOf(env, s));
      const ping = await hqStore(f.call, f.clock, HQ_OPS, "ping", {});
      expect(f.world.exitCodes).toEqual([0]);
      evidence({
        case: name,
        op: "ping",
        caller,
        ping,
        calls: calls(f.world),
        replies: f.world.replies,
        exitCodes: f.world.exitCodes,
      });
      if (name === "manual") {
        expect(caller).toEqual({
          ok: true,
          value: { from: "owner", owned: ["owner"], kind: "owner" },
        });
        expect(ping).toEqual({ ok: true, value: { session_id: null } });
      }
      if (name === "session") {
        expect(caller).toEqual({
          ok: true,
          value: { from: SID, owned: [SID, "eng:MOX-1"], kind: "session" },
        });
        expect(ping).toEqual({ ok: true, value: { session_id: SID } });
      }
      if (name === "missing") {
        expect(caller.ok).toBe(false);
        expect(ping.ok).toBe(false);
      }
    });
    for (const op of ops)
      test(`${name}: ${op}`, async () => {
        const f = setup(env, op);
        const before = snapshot(f.world);
        const result = await hqStore(f.call, f.clock, HQ_OPS, op, inputs[op]);
        expect(f.world.calls).toHaveLength(1);
        expect(f.world.exitCodes).toEqual([0]);
        const after = snapshot(f.world);
        evidence({
          case: name,
          op,
          caller: f.world.store((s) => callerOf(env, s)),
          calls: calls(f.world),
          replies: f.world.replies,
          exitCodes: f.world.exitCodes,
          result,
          before,
          after,
        });
        const reply = JSON.parse(f.world.replies[0] ?? "");
        if (name === "missing") {
          expect(reply).toEqual({
            ok: false,
            reason: `DEVD_SESSION_SECRET does not match session ${SID}`,
          });
          expect(result).toEqual({
            ok: false,
            error: {
              kind: "refused",
              message: `DEVD_SESSION_SECRET does not match session ${SID}`,
            },
          });
          expect(snapshot(f.world)).toEqual(before);
        } else if (op === "recordPmvVerdict" && name === "manual") {
          // A verdict is stored only for the verifier session that makes the call.
          expect(reply.ok).toBe(false);
          expect(snapshot(f.world).verdicts).toBe(before.verdicts);
        } else {
          expect(reply).toEqual({
            ok: true,
            value: OK_VALUE[op] ?? null,
          });
          expect(result.ok).toBe(true);
          expect(snapshot(f.world)).not.toEqual(before);
        }
      });
  }
  for (const op of ops)
    for (const input of ["{", '{"unexpected":true}'])
      test(`${op}: invalid input leaves store unchanged`, async () => {
        const f = setup({});
        const before = snapshot(f.world);
        const res = await run(["hq-store", op, input], { home: f.world.home, clock: f.clock });
        evidence({ case: "invalid", op, input, code: res.code, before, after: snapshot(f.world) });
        expect(res.code).toBe(2);
        expect(snapshot(f.world)).toEqual(before);
      });
  for (const op of ops) {
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: each operation has distinct observable effects.
    test(`${op}: dropped reply classified unreachable`, async () => {
      const f = setup(SESSION_ENV, op);
      let dropped = false;
      f.world.loseReplyIf = () => {
        if (dropped) return null;
        dropped = true;
        return { kind: "unreachable", detail: "fixture lost reply" };
      };
      const before = snapshot(f.world);
      const result = await hqStore(f.call, f.clock, HQ_OPS, op, inputs[op]);
      const after = snapshot(f.world);
      evidence({
        case: "lost-reply",
        op,
        calls: calls(f.world),
        replies: f.world.replies,
        exitCodes: f.world.exitCodes,
        result,
        before,
        after,
      });
      expect(f.world.exitCodes).toEqual(op === "recordPmvVerdict" ? [0] : [0, 0]);
      expect(f.world.calls).toHaveLength(op === "recordPmvVerdict" ? 1 : 2);
      expect(f.world.replies.map((reply) => JSON.parse(reply).ok)).toEqual(
        op === "recordPmvVerdict" ? [true] : [true, true],
      );
      if (op === "recordMerge") {
        expect(result).toEqual({ ok: true, value: false });
        expect(after.cards).toBe(1);
        expect(after.card?.merge_time).toBe(5000);
      }
      if (op === "recordLanding") {
        expect(result).toEqual({ ok: true, value: null });
        expect(after.landings).toBe(1);
        expect(after.landing).toBe(sha);
      }
      if (op === "recordPmvVerdict") {
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.kind).toBe("may-have-run");
        expect(after.verdicts).toBe(1);
        expect(after.events).toBe(1);
        expect(after.card).toMatchObject({
          input_tokens: 101,
          cache_read_tokens: 303,
          cache_creation_tokens: 404,
          output_tokens: 202,
        });
      }
    });
  }
  for (const op of ops.filter((op) => op !== "recordLanding"))
    test(`${op}: unreachable before execution`, async () => {
      const f = setup(SESSION_ENV, op);
      const before = snapshot(f.world);
      f.world.failIf = () => ({ kind: "unreachable", detail: "fixture offline" });
      const result = await hqStore(f.call, f.clock, HQ_OPS, op, inputs[op]);
      evidence({
        case: "pre-execution-unreachable",
        op,
        calls: calls(f.world),
        replies: f.world.replies,
        exitCodes: f.world.exitCodes,
        result,
        before,
        after: snapshot(f.world),
      });
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.error.kind).toBe(op === "recordMerge" ? "hq-down" : "may-have-run");
      expect(f.world.calls).toHaveLength(op === "recordMerge" ? 4 : 1);
      expect(f.world.replies).toHaveLength(0);
      expect(snapshot(f.world)).toEqual(before);
    });
});
