import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import * as address from "../../../src/messages/address.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";

const ENG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOPROJ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const row = (over: Partial<NewSession> & { secret_hash?: string }): NewSession => ({
  session_id: ENG,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: "P",
  machine: "hq",
  runtime: "claude",
  handle: "h",
  cwd: "/w",
  status: "running",
  started_at: 1_000,
  ...over,
});

function store(): Store {
  const s = Store.open(":memory:", new FakeClock(1));
  if (!s.ok) throw new Error(s.error.kind);
  // The first session is of another project, so a first-match resolver is wrong.
  s.value.insertSession(
    row({
      session_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      name: "tl:Q",
      role: "tl",
      project: "Q",
    }),
  );
  s.value.insertSession(row({}));
  s.value.insertSession(
    row({ session_id: NOPROJ, name: "eng:A-2", card_id: "A-2", project: null }),
  );
  return s.value;
}

// A base without the change has no such export: fail by assertion, not at load.
const resolveRole: typeof address.resolveRole = (...args) => {
  expect(address.resolveRole).toBeDefined();
  return address.resolveRole(...args);
};

const caller = (from: string): address.Caller => ({ from, owned: [from], kind: "session" });

describe("resolveRole", () => {
  test("bare tl is the tl of the caller's project", () => {
    const r = resolveRole("tl", caller(ENG), store());
    expect(r).toEqual({ ok: true, value: "tl:P" });
  });

  test("a caller with no project, or outside a session, is refused", () => {
    const refused = err("tl needs a project; use tl:<project>");
    expect(resolveRole("tl", caller(NOPROJ), store())).toEqual(refused);
    expect(resolveRole("tl", caller("owner"), store())).toEqual(refused);
    // A session row with the id `owner` does not make the owner a session.
    const s = store();
    s.insertSession(row({ session_id: "owner", name: "eng:A-3", card_id: "A-3" }));
    expect(resolveRole("tl", caller("owner"), s)).toEqual(refused);
  });

  test("any other address is unchanged", () => {
    for (const to of ["em", "owner", "tl:Q", "eng:A-1", ENG, "foo", "tl:"])
      expect(resolveRole(to, caller(ENG), store())).toEqual({ ok: true, value: to });
  });
});

describe("callerOf over a worker key", () => {
  const SSH = { SSH_ORIGINAL_COMMAND: "printf x; 'sh' 'env'" };
  const SECRET = "the-session-secret";

  /** A store with one live Engineer session that has a secret, and a clock at `now`. */
  function secured(now = 1_000): { store: Store; clock: FakeClock } {
    const clock = new FakeClock(now);
    const opened = Store.open(":memory:", clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.insertSession(row({ secret_hash: hashSessionSecret(SECRET) }));
    return { store: opened.value, clock };
  }

  test("a call with no session and no key is refused; without the marker it is the owner", () => {
    const { store: s } = secured();
    expect(address.workerKeyCall).toBeDefined();
    expect(address.workerKeyCall(SSH)).toBe(true);
    expect(address.workerKeyCall({ SSH_ORIGINAL_COMMAND: "" })).toBe(false);
    expect(address.workerKeyCall({})).toBe(false);
    expect(address.callerOf(SSH, s)).toEqual(
      err("a call over a worker key needs a session or an HQ key"),
    );
    expect(address.callerOf({}, s)).toEqual({
      ok: true,
      value: { from: "owner", owned: ["owner"], kind: "owner" },
    });
  });

  test("a live session with its secret is that session; a wrong secret is refused", () => {
    const { store: s } = secured();
    const env = { ...SSH, DEVD_SESSION_ID: ENG };
    expect(address.callerOf({ ...env, DEVD_SESSION_SECRET: SECRET }, s)).toEqual({
      ok: true,
      value: { from: ENG, owned: [ENG, "eng:A-1"], kind: "session" },
    });
    expect(address.callerOf({ ...env, DEVD_SESSION_SECRET: "wrong" }, s).ok).toBe(false);
    expect(address.callerOf(env, s).ok).toBe(false);
  });

  test("a key with its secret and a fresh event is a key caller with its card", () => {
    const { store: s, clock } = secured();
    expect(address.issueHqKey).toBeDefined();
    const issued = address.issueHqKey(s, "A-9");
    const env = { ...SSH, DEVD_HQ_KEY: issued.key, DEVD_SESSION_SECRET: issued.secret };
    expect(address.callerOf(env, s)).toEqual({
      ok: true,
      value: { from: `key:${issued.key}`, owned: [], kind: "key", card: "A-9" },
    });
    // The event holds the hash of the secret, never the secret.
    const event = s.eventsOfKind("hq.key")[0];
    expect(event?.data).toEqual({
      key: issued.key,
      card: "A-9",
      secret_hash: hashSessionSecret(issued.secret),
    });
    expect(JSON.stringify(event)).not.toContain(issued.secret);
    // A key lives HQ_KEY_MS from its event: alive just before, refused at the limit.
    clock.advance(address.HQ_KEY_MS - 1);
    expect(address.callerOf(env, s).ok).toBe(true);
    clock.advance(1);
    expect(address.callerOf(env, s).ok).toBe(false);
  });

  test("a wrong secret, no secret and an unknown key are refused", () => {
    const { store: s } = secured();
    expect(address.issueHqKey).toBeDefined();
    const issued = address.issueHqKey(s, "A-9");
    expect(
      address.callerOf({ ...SSH, DEVD_HQ_KEY: issued.key, DEVD_SESSION_SECRET: "wrong" }, s).ok,
    ).toBe(false);
    expect(address.callerOf({ ...SSH, DEVD_HQ_KEY: issued.key }, s).ok).toBe(false);
    expect(
      address.callerOf({ ...SSH, DEVD_HQ_KEY: "kunknown", DEVD_SESSION_SECRET: issued.secret }, s)
        .ok,
    ).toBe(false);
  });

  test("the newest event of a key decides, and a session beats a key in the same env", () => {
    const { store: s } = secured();
    expect(address.issueHqKey).toBeDefined();
    const issued = address.issueHqKey(s, "A-9");
    s.appendEvent("hq.key", {
      key: issued.key,
      card: "A-9",
      secret_hash: hashSessionSecret("new"),
    });
    const env = { ...SSH, DEVD_HQ_KEY: issued.key, DEVD_SESSION_SECRET: issued.secret };
    expect(address.callerOf(env, s).ok).toBe(false);
    const both = { ...env, DEVD_SESSION_ID: ENG, DEVD_SESSION_SECRET: SECRET };
    const caller = address.callerOf(both, s);
    expect(caller.ok && caller.value.kind).toBe("session");
  });

  test("only the owner is the operator", () => {
    expect(address.isOperator("owner")).toBe(true);
    expect(address.isOperator("key:k1")).toBe(false);
  });
});
