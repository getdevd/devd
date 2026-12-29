import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { HqOps } from "../../../src/cli/hq-ops.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { seedStart } from "../../helpers/verifier-seed.ts";

/**
 * The fake HQ is loaded inside each test and checked by assertion, so a base without the
 * verb fails the test instead of failing to load the file.
 */
async function world() {
  const mod = await import("../../helpers/hq-world.ts").catch(() => null);
  expect(mod).not.toBeNull();
  if (mod === null) throw new Error("no hq-world helper");
  return mod;
}

/** Runs `devd` with the given ops table on a fresh HQ home. */
async function hq(argv: readonly string[], hqOps?: HqOps, env: Record<string, string> = {}) {
  const w = await world();
  return w.run(argv, { home: w.homeWith({}), clock: new FakeClock(1), env, hqOps });
}

const counting = (count: { n: number }): HqOps => ({
  count: {
    idempotent: true,
    input: z.strictObject({}),
    output: z.unknown(),
    run: () => {
      count.n++;
      return null;
    },
  },
});

describe("devd hq-store", () => {
  test("ping on an HQ store with no session variables answers null and exits 0", async () => {
    const res = await hq(["hq-store", "ping", "{}"]);
    expect(res).toEqual({ code: 0, out: '{"ok":true,"value":{"session_id":null}}\n', err: "" });
  });

  test("ping with the caller's variables answers the session id", async () => {
    const w = await world();
    const fake = new w.HqWorld(new FakeClock(1));
    const res = await w.run(["hq-store", "ping", "{}"], {
      home: fake.home,
      clock: fake.clock,
      env: w.SESSION_ENV,
    });
    expect(JSON.parse(res.out)).toEqual({ ok: true, value: { session_id: w.SID } });
  });

  test("a worker landing records the building Engineer's project even when another shares its checkout", async () => {
    const w = await world();
    const fake = new w.HqWorld(new FakeClock(1));
    const configPath = join(fake.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.projects.other = { ...config.projects.devd };
    writeFileSync(configPath, JSON.stringify(config));
    fake.store((s) =>
      s.insertSession({
        session_id: crypto.randomUUID(),
        name: "eng:MOX-1",
        role: "engineer",
        card_id: "MOX-1",
        project: "other",
        machine: "w1",
        runtime: "claude",
        handle: "older-project",
        cwd: "/w",
        status: "gone",
        started_at: 2,
      }),
    );
    const landing = {
      card_id: "MOX-1",
      commit: "a".repeat(40),
      repo: "/worker/checkout",
      merge_time: 1,
      card_class: "1-3",
      connection: "one",
    };
    config.projects.devd.repos = { renamed: { path: "/r/o/devd" } };
    writeFileSync(configPath, JSON.stringify(config));
    for (const op of ["finishLanding", "adoptLanding"]) {
      const args = op === "adoptLanding" ? { ...landing, project: "other" } : landing;
      const refusal = await w.run(["hq-store", op, JSON.stringify(args)], {
        home: fake.home,
        clock: fake.clock,
        env: w.SESSION_ENV,
      });
      expect(JSON.parse(refusal.out)).toEqual({
        ok: false,
        reason:
          "the building Engineer's repository is missing from its project on HQ; repair the mapping and retry",
      });
      expect(fake.store((s) => s.newestLanding("MOX-1"))).toBeNull();
    }
    delete config.projects.devd.repos;
    writeFileSync(configPath, JSON.stringify(config));
    const result = await w.run(["hq-store", "finishLanding", JSON.stringify(landing)], {
      home: fake.home,
      clock: fake.clock,
      env: w.SESSION_ENV,
    });
    expect(JSON.parse(result.out)).toEqual({ ok: true, value: true });
    fake.store((s) => {
      const recorded = s.newestLanding("MOX-1");
      expect(recorded).toMatchObject({ repo: "/r/o/devd", project: "devd" });
    });
    const foreign = await w.run(
      ["hq-store", "recordLanding", JSON.stringify({ card_id: "MOX-2", commit: landing.commit })],
      { home: fake.home, clock: fake.clock, env: w.SESSION_ENV },
    );
    expect(JSON.parse(foreign.out)).toEqual({
      ok: false,
      reason: "a building Engineer can record only its own card",
    });
  });

  for (const name of ["nope", "toString", "constructor", "__proto__"]) {
    test(`the op ${name} is unknown: exit 2, and the known ops are named`, async () => {
      const res = await hq(["hq-store", name, "{}"]);
      expect(res.code).toBe(2);
      expect(res.out).toBe("");
      expect(res.err).toContain("known ops: ping");
    });
  }

  test("malformed JSON exits 2 and names the problem", async () => {
    const res = await hq(["hq-store", "ping", "{not json"]);
    expect(res.code).toBe(2);
    expect(res.out).toBe("");
    expect(res.err).toContain("not JSON");
  });

  test("input the schema rejects exits 2 and the handler does not run", async () => {
    const count = { n: 0 };
    const bad = await hq(["hq-store", "count", '{"x":1}'], counting(count));
    expect(bad.code).toBe(2);
    expect(bad.out).toBe("");
    expect(bad.err).toContain("bad input for count");
    expect(count.n).toBe(0);
    // The same table with valid input does run the handler.
    const good = await hq(["hq-store", "count", "{}"], counting(count));
    expect(good.out).toBe('{"ok":true,"value":null}\n');
    expect(count.n).toBe(1);
  });

  test("a handler that throws prints a refusal", async () => {
    const w = await world();
    const res = await hq(["hq-store", "testFail", "{}"], w.TEST_HQ_OPS);
    expect(res).toEqual({
      code: 0,
      out: '{"ok":false,"reason":"the op failed on purpose"}\n',
      err: "",
    });
  });

  test("a result that cannot be encoded prints a refusal, not a crash", async () => {
    const hqOps: HqOps = {
      big: { idempotent: true, input: z.strictObject({}), output: z.unknown(), run: () => 1n },
    };
    const res = await hq(["hq-store", "big", "{}"], hqOps);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.out).ok).toBe(false);
  });

  test("a DEVD_SESSION_ID that HQ does not know is refused", async () => {
    const w = await world();
    const res = await hq(["hq-store", "ping", "{}"], undefined, w.SESSION_ENV);
    expect(JSON.parse(res.out)).toEqual({
      ok: false,
      reason: `DEVD_SESSION_ID ${w.SID} is not a known session`,
    });
  });
});

const SHA = "a".repeat(40);

describe("devd hq-store for an HQ key", () => {
  const SSH = { SSH_ORIGINAL_COMMAND: "printf x; 'sh' 'env'" };
  const USAGE = {
    input_tokens: 1,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 1,
  };
  const verdict = (card: string) => ({
    row: { card_id: card, commit_sha: SHA, verdict: "PASS", criteria: "[]" },
    usage: USAGE,
    verifier: "44444444-4444-4444-8444-444444444444",
  });

  /** HQ with a key for MOX-5 and a live Engineer session with a secret. */
  async function keyed() {
    const w = await world();
    const { issueHqKey } = await import("../../../src/messages/address.ts");
    const { hashSessionSecret } = await import("../../../src/sessions/secret.ts");
    expect(issueHqKey).toBeDefined();
    const fake = new w.HqWorld(new FakeClock(1_000_000));
    fake.store((s) => {
      s.recordSessionExit(w.SID, "done");
    });
    const sid = "44444444-4444-4444-8444-444444444444";
    fake.store((s) =>
      s.insertSession({
        session_id: sid,
        name: "eng:MOX-5",
        role: "engineer",
        card_id: "MOX-5",
        project: "devd",
        machine: "w1",
        runtime: "claude",
        handle: sid,
        cwd: "/w",
        status: "running",
        started_at: 1,
        secret_hash: hashSessionSecret("sec"),
        verifier: true,
      }),
    );
    fake.store((s) => seedStart(s, "MOX-5", SHA, sid));
    const key = fake.store((s) => issueHqKey(s, "MOX-5"));
    const call = (op: string, input: unknown, env: Record<string, string>) =>
      w.run(["hq-store", op, JSON.stringify(input)], {
        home: fake.home,
        clock: fake.clock,
        env,
      });
    const asKey = { ...SSH, DEVD_HQ_KEY: key.key, DEVD_SESSION_SECRET: key.secret };
    const asSession = { ...SSH, DEVD_SESSION_ID: sid, DEVD_SESSION_SECRET: "sec" };
    const events = () => fake.store((s) => JSON.stringify(s.listEvents()));
    return { fake, key, call, asKey, asSession, events };
  }

  test("only the verifier session of the card stores a verdict: a key and another session are refused", async () => {
    const t = await keyed();
    const key = await t.call("recordPmvVerdict", verdict("MOX-5"), t.asKey);
    expect(JSON.parse(key.out)).toEqual({
      ok: false,
      reason: "recordPmvVerdict is not for an HQ key",
    });
    const other = await t.call(
      "recordPmvVerdict",
      { ...verdict("MOX-5"), verifier: "55555555-5555-4555-8555-555555555555" },
      t.asSession,
    );
    expect(JSON.parse(other.out).ok).toBe(false);
    expect(t.fake.store((s) => s.getPmvVerdict("MOX-5", SHA))).toBeNull();
    const own = await t.call("recordPmvVerdict", verdict("MOX-5"), t.asSession);
    expect(JSON.parse(own.out)).toEqual({ ok: true, value: { stored: true } });
    expect(t.fake.store((s) => s.getPmvVerdict("MOX-5", SHA))?.verdict).toBe("PASS");
  });

  test("appendEvent needs data.card to be the key's card; a session appends for another card", async () => {
    const t = await keyed();
    const before = t.events();
    for (const data of [{ card: "MOX-6" }, { note: "no card" }]) {
      const res = await t.call("appendEvent", { kind: "pmv.attempt-end", data }, t.asKey);
      expect(JSON.parse(res.out)).toEqual({
        ok: false,
        reason: "appendEvent is for card MOX-5 only",
      });
    }
    expect(t.events()).toBe(before);
    const own = await t.call(
      "appendEvent",
      { kind: "pmv.attempt-end", data: { card: "MOX-5" } },
      t.asKey,
    );
    expect(JSON.parse(own.out).ok).toBe(true);
    const session = await t.call(
      "appendEvent",
      { kind: "x.y", data: { card: "MOX-6" } },
      t.asSession,
    );
    expect(JSON.parse(session.out).ok).toBe(true);
  });

  test("a key is refused recordOutcome and waiveFinding", async () => {
    const t = await keyed();
    const before = t.events();
    const outcome = {
      outcome_id: "o1",
      card: "MOX-5",
      session_id: null,
      attempt: null,
      form: "done",
      reason: "done",
      data: { card: "MOX-5" },
    };
    const out = await t.call("recordOutcome", outcome, t.asKey);
    expect(JSON.parse(out.out)).toEqual({
      ok: false,
      reason: "recordOutcome is not for an HQ key",
    });
    const waive = await t.call(
      "waiveFinding",
      { card: "MOX-5", finding: "F1", reason: "r", caller_role: "tl", session_id: null },
      t.asKey,
    );
    expect(JSON.parse(waive.out)).toEqual({
      ok: false,
      reason: "waiveFinding is not for an HQ key",
    });
    expect(t.events()).toBe(before);
  });

  test("an appendEvent of kind hq.key is refused for a key, a session and the owner", async () => {
    const t = await keyed();
    const forged = {
      kind: "hq.key",
      data: { key: t.key.key, card: "MOX-5", secret_hash: "0".repeat(64) },
    };
    const newest = () => t.fake.store((s) => s.eventWhere("hq.key", { key: t.key.key }, "newest"));
    const first = newest();
    for (const env of [t.asKey, t.asSession, {}]) {
      const res = await t.call("appendEvent", forged, env);
      const reply = JSON.parse(res.out);
      expect(reply.ok).toBe(false);
      expect(reply.reason).toContain("hq.key events are written by HQ only");
    }
    // The key's newest event, and so its age, did not change.
    expect(newest()).toEqual(first);
    const still = await t.call("getCard", { card_id: "MOX-5" }, t.asKey);
    expect(JSON.parse(still.out).ok).toBe(true);
  });

  test("an authenticated worker cannot submit a spec-cap decision or reset through generic events", async () => {
    const t = await keyed();
    const before = t.events();
    for (const kind of [
      "spec.cap-noticed",
      "spec.cap-asked",
      "spec.cap-reminded",
      "spec.decision",
      "spec.series-reset",
    ]) {
      for (const env of [t.asKey, t.asSession]) {
        const res = await t.call("appendEvent", { kind, data: { card: "MOX-5" } }, env);
        expect(JSON.parse(res.out)).toEqual({
          ok: false,
          reason: `${kind} events are written by HQ only`,
        });
      }
    }
    expect(t.events()).toBe(before);
  });

  test("a verifier may report a verdict but cannot write the landing or its verification start", async () => {
    const t = await keyed();
    const before = t.events();
    for (const kind of ["card.landed", "verify.started"]) {
      for (const env of [t.asKey, t.asSession]) {
        const res = await t.call("appendEvent", { kind, data: { card: "MOX-5" } }, env);
        expect(JSON.parse(res.out)).toEqual({
          ok: false,
          reason: `${kind} events are written by HQ only`,
        });
      }
    }
    const landing = {
      card_id: "MOX-5",
      commit: "b".repeat(40),
      repo: "/other/checkout",
      merge_time: 1,
      card_class: "1-3",
      connection: "one",
    };
    const writes: [string, unknown][] = [
      ["finishLanding", landing],
      ["adoptLanding", { ...landing, project: "other" }],
      ["recordLanding", { card_id: landing.card_id, commit: landing.commit }],
      [
        "recordMerge",
        {
          card_id: landing.card_id,
          repo: landing.repo,
          merge_time: landing.merge_time,
          card_class: landing.card_class,
        },
      ],
      [
        "recordRepoLanding",
        {
          card_id: landing.card_id,
          repo: landing.repo,
          repo_key: "app",
          commit_sha: landing.commit,
          base_commit: SHA,
          head_tree: landing.commit,
          changed_files: 1,
          merged_at: 1,
        },
      ],
    ];
    for (const [operation, input] of writes) {
      const res = await t.call(operation, input, t.asSession);
      expect(JSON.parse(res.out)).toEqual({
        ok: false,
        reason: "a verifier or tester cannot record a landing",
      });
    }
    expect(t.events()).toBe(before);
  });

  test("an op that is not in KEY_OPS is refused for a key and runs for a session", async () => {
    const t = await keyed();
    const res = await t.call(
      "sessionAttempt",
      { session_id: t.fake.row()?.session_id ?? "x" },
      t.asKey,
    );
    expect(JSON.parse(res.out)).toEqual({
      ok: false,
      reason: "sessionAttempt is not for an HQ key",
    });
    const session = await t.call(
      "sessionAttempt",
      { session_id: t.fake.row()?.session_id ?? "x" },
      t.asSession,
    );
    expect(JSON.parse(session.out).ok).toBe(true);
  });
});

describe("KEY_OPS and the payloads the real clients send", () => {
  /** The payload of each op as its client builds it, for card `c`. */
  const payload = (op: string, c: string): unknown =>
    ({
      ping: {},
      reviewSettings: {},
      // src/cli/hq-events.ts: { kind, data } with the card in data.
      appendEvent: { kind: "pmv.attempt-end", data: { card: c, attempt: "a1" } },
      getCard: { card_id: c },
      landingCommit: { card_id: c },
      landingState: { card_id: c },
      newestLanding: { card_id: c },
      repoLandings: { card: c },
      getPmvVerdict: { card: c, commit: SHA },
      // src/cli/review.ts: raiseCap
      raiseCap: { card: c, text: "t", paths: ["a.ts"] },
      // src/trackers/stage.ts: a worker's stage change.
      stageCard: { card: c, connection: "one", from: "todo", to: "in_review", cause: "review" },
      // src/ship/checks-records.ts: the records of a ship call.
      recordChecksWindow: { card: c, head: SHA, created_at: 1 },
      recordChecksRead: { card: c, head: SHA, rule: "none", outcome: "merge", results: [] },
      recordMerged: { card: c, head: SHA, merge_commit: SHA, no_environment: true },
    })[op];

  test("each op passes for the key's card and fails for another; ping and reviewSettings pass for both", async () => {
    const ops = await import("../../../src/cli/hq-ops.ts").catch(() => null);
    expect(ops?.KEY_OPS).toBeDefined();
    if (ops === null) throw new Error("no ops");
    expect(Object.keys(ops.KEY_OPS).sort()).toEqual(
      [
        "ping",
        "reviewSettings",
        "appendEvent",
        "getCard",
        "landingCommit",
        "landingState",
        "newestLanding",
        "repoLandings",
        "getPmvVerdict",
        "raiseCap",
        "stageCard",
        "recordChecksWindow",
        "recordChecksRead",
        "recordMerged",
      ].sort(),
    );
    for (const op of Object.keys(ops.KEY_OPS)) {
      const own = payload(op, "MOX-5");
      // The payload is one the op's own schema accepts.
      expect(ops.HQ_OPS[op]?.input.safeParse(own).success, `${op} payload fits its schema`).toBe(
        true,
      );
      expect(ops.keyOpRefusal(op, own, "MOX-5"), op).toBeNull();
      const other = ops.keyOpRefusal(op, payload(op, "MOX-6"), "MOX-5");
      if (op === "ping" || op === "reviewSettings") expect(other).toBeNull();
      else expect(other, op).toBe(`${op} is for card MOX-5 only`);
    }
  });

  test("an op with no entry is not for a key, whatever its name inherits", async () => {
    const ops = await import("../../../src/cli/hq-ops.ts").catch(() => null);
    expect(ops?.keyOpRefusal).toBeDefined();
    if (ops === null) throw new Error("no ops");
    for (const op of ["recordOutcome", "toString", "__proto__", "constructor"])
      expect(ops.keyOpRefusal(op, {}, "MOX-5")).toBe(`${op} is not for an HQ key`);
  });
});
