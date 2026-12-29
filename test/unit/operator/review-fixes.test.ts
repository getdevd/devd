import { expect, test } from "bun:test";
import { join } from "node:path";
import { verifierCallerRefusal } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(operatorOn: boolean) {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000_000), { operatorOn });
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const row = (id: string, name: string, role: "em" | "operator") =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
    });
  row("s-em", "em", "em");
  row("s-ops", "ops", "operator");
  return store;
}

test("a notice that devd tell stores as sent by the owner goes to ops by its kind, and the owner's own line stays", () => {
  const s = open(true);
  const notice = s.addDevdMessage({
    kind: "card-landed",
    type: "message",
    from: "owner",
    to: "em",
    text: "landed",
  });
  const digest = s.addDevdMessage({
    kind: "digest-due",
    type: "message",
    from: "owner",
    to: "em",
    text: "digest",
  });
  const line = s.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "em",
    text: "hello",
  });
  expect([notice, digest, line].map((id) => s.getMessage(id)?.to_addr)).toEqual([
    "ops",
    "em",
    "em",
  ]);
});

test("switching the split on moves an open ask that was already acknowledged, and not an answered one", () => {
  const s = open(false);
  const open1 = s.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:p",
    to: "em",
    text: "q1",
  });
  const answered = s.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:q",
    to: "em",
    text: "q2",
  });
  s.ackMessages([open1], ["em"]);
  s.addMessage({
    kind: "session-answer",
    type: "message",
    from: "em",
    to: "tl:q",
    text: "a2",
    reply_to: answered,
  });
  s.setOperatorOn(true);
  expect(s.moveWaitingMessages("on")).toBe(1);
  expect(s.getMessage(open1)?.to_addr).toBe("ops");
  expect(s.getMessage(answered)?.to_addr).toBe("em");
  expect(s.moveWaitingMessages("off")).toBe(1);
  expect(s.getMessage(open1)?.to_addr).toBe("em");
});

test("the operator may start a verifier, as the EM may", () => {
  const s = open(true);
  const env = (id: string) => ({ DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: "s" });
  expect(verifierCallerRefusal("p", env("s-em"), s)).toBeNull();
  expect(verifierCallerRefusal("p", env("s-ops"), s)).toBeNull();
});
