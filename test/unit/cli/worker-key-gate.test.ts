import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { LATEST_SCHEMA_VERSION, Store } from "../../../src/core/store.ts";
import * as address from "../../../src/messages/address.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { depsFor, HqWorld, homeWith, run, SID, workerCall } from "../../helpers/hq-world.ts";

const SSH = { SSH_ORIGINAL_COMMAND: "printf x; 'sh' 'env'" };
const ENG = "11111111-1111-4111-8111-111111111111";
const TL = "22222222-2222-4222-8222-222222222222";
const SECRET = "engineer-secret";
const GET_CARD = ["hq-store", "getCard", '{"card_id":"MOX-9"}'];

/** HQ with a live Engineer and a live TL session, each with a secret. */
function world() {
  const hq = new HqWorld(new FakeClock(1_000_000));
  const session = (id: string, role: "engineer" | "tl", name: string) =>
    hq.store((s) =>
      s.insertSession({
        session_id: id,
        name,
        role,
        card_id: role === "engineer" ? "MOX-9" : null,
        project: "devd",
        machine: role === "engineer" ? "w1" : "hq",
        runtime: "claude",
        handle: id,
        cwd: "/w",
        status: "running",
        started_at: 1,
        secret_hash: hashSessionSecret(SECRET),
      }),
    );
  session(ENG, "engineer", "eng:MOX-9");
  session(TL, "tl", "tl:devd");
  const at = (env: Record<string, string>, argv: readonly string[]) =>
    run(argv, { home: hq.home, clock: hq.clock, env: { ...SSH, ...env }, hqOps: hq.hqOps });
  return { hq, at, db: join(hq.home, ".devd", "devd.db") };
}

/** Every row of every table, to see whether a call wrote. */
function dump(path: string): string {
  const db = new Database(path, { readonly: true });
  try {
    const names = z
      .array(z.strictObject({ name: z.string() }))
      .parse(db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all());
    return JSON.stringify(names.map((t) => db.query(`SELECT * FROM ${t.name}`).all()));
  } finally {
    db.close();
  }
}

const session = (id: string) => ({ DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: SECRET });

describe("main over a worker key", () => {
  test("no session: sessions, machine list and hq-store getCard exit 126 and write nothing", async () => {
    const w = world();
    const before = dump(w.db);
    for (const argv of [["sessions"], ["machine", "list"], GET_CARD]) {
      const res = await w.at({}, argv);
      expect(res.code).toBe(126);
      expect(res.err).toContain("devd: refused:");
      expect(res.out).toBe("");
    }
    // `callerOf` itself says why a call with no session and no key is refused.
    const why = await w.at({}, GET_CARD);
    expect(why.err).toContain("a call over a worker key needs a session or an HQ key");
    expect(dump(w.db)).toBe(before);
  });

  test("hq-store ping {} with no session answers, through the real main and hqStoreCommand", async () => {
    const w = world();
    const res = await w.at({}, ["hq-store", "ping", "{}"]);
    expect(res.code).toBe(0);
    expect(res.out).toBe('{"ok":true,"value":{"session_id":null}}\n');
  });

  test("a ping that names a session or a key is checked like any other call", async () => {
    const w = world();
    const wrong = await w.at({ DEVD_SESSION_ID: ENG, DEVD_SESSION_SECRET: "wrong" }, [
      "hq-store",
      "ping",
      "{}",
    ]);
    expect(wrong.code).toBe(126);
    const key = await w.at({ DEVD_HQ_KEY: "kmade-up", DEVD_SESSION_SECRET: "x" }, [
      "hq-store",
      "ping",
      "{}",
    ]);
    expect(key.code).toBe(126);
    // The same ping with the live session's secret answers as that session.
    const right = await w.at(session(ENG), ["hq-store", "ping", "{}"]);
    expect(right.out).toContain(`"session_id":"${ENG}"`);
  });

  test("a live Engineer session: sessions exits 126; hq-store getCard answers", async () => {
    const w = world();
    const before = dump(w.db);
    const refused = await w.at(session(ENG), ["sessions"]);
    expect(refused.code).toBe(126);
    expect(refused.err).toContain("devd: refused:");
    expect(dump(w.db)).toBe(before);
    const ok = await w.at(session(ENG), GET_CARD);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('"ok":true');
  });

  test("a live tl session is refused", async () => {
    const w = world();
    for (const argv of [GET_CARD, ["inbox"]]) {
      const res = await w.at(session(TL), argv);
      expect(res.code).toBe(126);
      expect(res.err).toContain("devd: refused:");
    }
  });

  test("a key caller is refused tell and answers hq-store getCard for its card only", async () => {
    const w = world();
    expect(address.issueHqKey).toBeDefined();
    const key = w.hq.store((s) => address.issueHqKey(s, "MOX-9"));
    const env = { DEVD_HQ_KEY: key.key, DEVD_SESSION_SECRET: key.secret };
    const before = dump(w.db);
    const tell = await w.at(env, ["tell", "owner", "hello"]);
    expect(tell.code).toBe(126);
    expect(tell.err).toContain("an HQ key may run hq-store only");
    expect(dump(w.db)).toBe(before);
    const own = await w.at(env, GET_CARD);
    expect(own.code).toBe(0);
    expect(own.out).toContain('"ok":true');
    const other = await w.at(env, ["hq-store", "getCard", '{"card_id":"MOX-8"}']);
    expect(other.out).toContain("getCard is for card MOX-9 only");
  });

  test("an expired key and a wrong secret are refused before the verb runs", async () => {
    const w = world();
    expect(address.issueHqKey).toBeDefined();
    const key = w.hq.store((s) => address.issueHqKey(s, "MOX-9"));
    expect(
      (await w.at({ DEVD_HQ_KEY: key.key, DEVD_SESSION_SECRET: "wrong" }, GET_CARD)).code,
    ).toBe(126);
    w.hq.clock.advance(4 * 60 * 60 * 1000 + 1);
    const late = await w.at({ DEVD_HQ_KEY: key.key, DEVD_SESSION_SECRET: key.secret }, GET_CARD);
    expect(late.code).toBe(126);
  });
});

describe("the gate never changes the store of a caller it has not proven", () => {
  const made = { DEVD_SESSION_ID: "made-up", DEVD_SESSION_SECRET: "x" };
  const call = (home: string) =>
    run(GET_CARD, { home, clock: new FakeClock(1), env: { ...SSH, ...made } });

  test("a missing store is not created, and a bare ping still answers", async () => {
    const home = homeWith({});
    const db = join(home, ".devd", "devd.db");
    const res = await call(home);
    expect(res.code).toBe(126);
    expect(res.err).toContain("devd: refused:");
    expect(existsSync(db)).toBe(false);
    const ping = await run(["hq-store", "ping", "{}"], {
      home,
      clock: new FakeClock(1),
      env: SSH,
    });
    expect(ping.out).toBe('{"ok":true,"value":{"session_id":null}}\n');
    expect(existsSync(db)).toBe(false);
  });

  test("a store at an older schema keeps its bytes", async () => {
    const home = homeWith({});
    const path = join(home, ".devd", "devd.db");
    const old = new Database(path, { create: true });
    old.run("CREATE TABLE marker (x TEXT)");
    old.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION - 1}`);
    old.close();
    const before = readFileSync(path);
    const res = await call(home);
    expect(res.code).toBe(126);
    expect(Buffer.compare(readFileSync(path), before)).toBe(0);
  });

  test("a current store with a deferred index dropped keeps its bytes, mode, mtime and indexes", async () => {
    const home = homeWith({});
    const path = join(home, ".devd", "devd.db");
    const opened = Store.open(path, new FakeClock(1));
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.close();
    const raw = new Database(path);
    raw.run("DROP INDEX events_kind_at");
    raw.close();
    const indexes = () => {
      const db = new Database(path, { readonly: true });
      try {
        return JSON.stringify(
          db.query("SELECT name FROM sqlite_master WHERE type='index' ORDER BY 1").all(),
        );
      } finally {
        db.close();
      }
    };
    const stat = statSync(path);
    const before = { bytes: readFileSync(path), list: indexes() };
    expect(before.list).not.toContain("events_kind_at");
    const res = await call(home);
    expect(res.code).toBe(126);
    const after = statSync(path);
    expect(Buffer.compare(readFileSync(path), before.bytes)).toBe(0);
    expect(after.mode).toBe(stat.mode);
    expect(after.mtimeMs).toBe(stat.mtimeMs);
    expect(indexes()).toBe(before.list);
  });
});

describe("the owner-prompt hand-off and the retry of an outcome", () => {
  test("hq owner-prompt of an Engineer session passes the gate; hq sessions does not", async () => {
    const w = world();
    const prompt = await w.at(session(ENG), [
      "hq",
      "owner-prompt",
      "--session",
      ENG,
      "--role",
      "engineer",
      "--project",
      "devd",
      "--card",
      "MOX-9",
      "--uid",
      "u1",
    ]);
    expect(prompt.code).not.toBe(126);
    const bad = await w.at(session(ENG), ["hq", "sessions"]);
    expect(bad.code).toBe(126);
    expect(bad.err).toContain("devd: refused:");
  });

  test("hqCallFor sends hq owner-prompt and refuses hq sessions before any transport call", async () => {
    const hq = new HqWorld(new FakeClock(1));
    const call = workerCall(hq);
    const sent = await call(["hq", "owner-prompt", "--session", SID], { timeoutMs: 1 });
    expect(sent.ok).toBe(true);
    expect(hq.calls).toHaveLength(1);
    const refused = await call(["hq", "sessions"], { timeoutMs: 1 });
    expect(refused.ok).toBe(false);
    expect(hq.calls).toHaveLength(1);
  });

  test("a recordOutcome retry from a session that ended done passes the gate", async () => {
    const gate = await import("../../../src/cli/worker-key-gate.ts").catch(() => null);
    expect(gate?.workerKeyRefusal).toBeDefined();
    const workerKeyRefusal = gate?.workerKeyRefusal ?? (() => "the gate is missing");
    const w = world();
    w.hq.store((s) => {
      s.recordSessionExit(ENG, "done");
    });
    const deps = (env: Record<string, string>) =>
      depsFor(
        { home: w.hq.home, clock: w.hq.clock, env: { ...SSH, ...env } },
        () => {},
        () => {},
      );
    const outcome = ["hq-store", "recordOutcome", "{}"];
    expect(workerKeyRefusal(outcome, deps(session(ENG)))).toBeNull();
    // A call that is not an outcome op, and a session that was stopped, do not get the retry.
    expect(workerKeyRefusal(["hq-store", "recordMerge", "{}"], deps(session(ENG)))).toContain(
      "refused",
    );
    w.hq.store((s) => {
      s.insertSession({
        session_id: "33333333-3333-4333-8333-333333333333",
        name: "eng:MOX-7",
        role: "engineer",
        card_id: "MOX-7",
        project: "devd",
        machine: "w1",
        runtime: "claude",
        handle: "h",
        cwd: "/w",
        status: "running",
        started_at: 1,
        secret_hash: hashSessionSecret(SECRET),
      });
      s.recordSessionExit("33333333-3333-4333-8333-333333333333", "stop");
    });
    expect(
      workerKeyRefusal(
        outcome,
        deps({
          DEVD_SESSION_ID: "33333333-3333-4333-8333-333333333333",
          DEVD_SESSION_SECRET: SECRET,
        }),
      ),
    ).toContain("refused");
  });
});
