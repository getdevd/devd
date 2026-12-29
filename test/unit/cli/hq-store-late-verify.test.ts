import { describe, expect, test } from "bun:test";
import { lateVerifyCall } from "../../../src/cli/hq-store.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { callerOf } from "../../../src/messages/address.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";

const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function goneSession(reason: "stop" | "idle"): Store {
  const opened = Store.open(":memory:", new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: ID,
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
    secret_hash: hashSessionSecret("s"),
  });
  opened.value.recordSessionExit(ID, reason);
  return opened.value;
}

describe("a verify of a session that has ended", () => {
  const env = { DEVD_SESSION_ID: ID, DEVD_SESSION_SECRET: "s" };

  test("only the verify events and the verification row count as late calls", () => {
    expect(lateVerifyCall("appendEvent", { kind: "verify.attempt", data: {} })).toBe(true);
    expect(lateVerifyCall("recordVerification", {})).toBe(true);
    expect(lateVerifyCall("appendEvent", { kind: "command.ok", data: { command: "ship" } })).toBe(
      false,
    );
    expect(lateVerifyCall("appendEvent", { kind: "command.ok", data: {} })).toBe(false);
    expect(lateVerifyCall("appendEvent", { kind: "card.done", data: { command: "verify" } })).toBe(
      false,
    );
    expect(lateVerifyCall("recordOutcome", {})).toBe(false);
  });

  test("the result of a verify is a late call, pass or fail", () => {
    for (const kind of ["command.ok", "command.failed"])
      expect(lateVerifyCall("appendEvent", { kind, data: { command: "verify" } })).toBe(true);
  });

  test("a gone session of exit reason stop is accepted for a late call and refused otherwise", () => {
    const store = goneSession("stop");
    expect(callerOf(env, store, { late: true }).ok).toBe(true);
    expect(callerOf(env, store, { retry: true }).ok).toBe(false);
    expect(callerOf(env, store).ok).toBe(false);
  });

  test("a late call still needs the session's secret", () => {
    const store = goneSession("stop");
    expect(callerOf({ ...env, DEVD_SESSION_SECRET: "x" }, store, { late: true }).ok).toBe(false);
  });
});
