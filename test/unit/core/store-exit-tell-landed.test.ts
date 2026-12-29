import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { type ExitReason, type NewSession, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "11111111-1111-4111-8111-111111111111";
const SHA = "abcdef0123456789abcdef0123456789abcdef01";

function open(landed: boolean): Store {
  const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  const store = res.value;
  const s: NewSession = {
    session_id: ID,
    name: "eng:MOX-1",
    role: "engineer",
    card_id: "MOX-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h1",
    cwd: "/w/MOX-1",
    status: "running",
    started_at: 7_000,
  };
  store.insertSession(s);
  if (landed) store.recordLanding(CardId.parse("MOX-1"), SHA);
  return store;
}

const texts = (store: Store) => store.messagesOf(["tl:p1"]).map((m) => m.text);

const cases: [ExitReason | null, string][] = [
  ["stop", "stopped"],
  ["idle", "stopped idle after 2 nudges"],
  ["wall-time", "stopped at the wall-time limit"],
  [null, "process gone"],
];

describe("exit tell and landing", () => {
  test.each(cases)("landed card, reason %s: suffix", (reason, how) => {
    const store = open(true);
    store.recordSessionExit(ID, reason);
    expect(texts(store)).toEqual([`MOX-1 ended (${how}; landed at abcdef012345)`]);
  });

  test.each(cases)("no landing, reason %s: no suffix", (reason, how) => {
    const store = open(false);
    store.recordSessionExit(ID, reason);
    expect(texts(store)).toEqual([`MOX-1 ended (${how})`]);
  });

  test.each(["tl:p1", "em"])("stop by %s of a landed card sends no tell", (by) => {
    const store = open(true);
    store.recordSessionExit(ID, "stop", by);
    expect(texts(store)).toEqual([]);
  });

  test("done and blocked keep their text for a landed card", () => {
    const done = open(true);
    done.appendEvent("card.done", { card: "MOX-1", session: ID });
    done.recordSessionExit(ID, "done");
    expect(texts(done)).toEqual(["MOX-1 ended (done)"]);
    const blocked = open(true);
    blocked.appendEvent("card.blocked", { card: "MOX-1", session: ID, reason: "why" });
    blocked.recordSessionExit(ID, "done");
    expect(texts(blocked)).toEqual(["MOX-1 ended (blocked: why)"]);
  });
});
