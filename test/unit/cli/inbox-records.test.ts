/** `devd inbox --records` lists the records of a role; `devd inbox` and `--wait` never see them. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inboxCommand } from "../../../src/cli/messages.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MESSAGE_KINDS } from "../../../src/core/message-kinds.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TL = "11111111-1111-4111-8111-111111111111";
const MIN = 60_000;
const ENV = {
  DEVD_SESSION_SECRET: "test-secret",
  DEVD_SESSION_ID: TL,
  DEVD_ROLE: "tl",
  DEVD_PROJECT: "P",
};

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ inbox: { wait_minutes: 1 } }));
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const row: NewSession = {
    session_id: TL,
    name: "tl:P",
    role: "tl",
    card_id: null,
    project: "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  };
  store.insertSession(row);
  async function inbox(...args: string[]) {
    let out = "";
    let err = "";
    const code = await inboxCommand(
      args,
      depsFor(
        { home, clock, env: ENV },
        (t) => {
          out += t;
        },
        (t) => {
          err += t;
        },
      ),
    );
    return { code, out, err };
  }
  return { store, clock, inbox };
}

describe("devd inbox --records", () => {
  test("lists the record for the team lead and no session send; devd inbox lists the tell and the ask and not the record", async () => {
    expect(MESSAGE_KINDS).toContain("session-tell");
    expect(MESSAGE_KINDS).toContain("session-ask");
    const w = world();
    const record = w.store.addDevdMessage({
      kind: "engineer-ended-done",
      type: "message",
      from: "devd",
      to: "tl:P",
      text: "A-1 ended (done)",
    });
    const tell = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "eng:A-1",
      to: "tl:P",
      text: "A-1 needs a look",
    });
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "tl:P",
      text: "which key?",
    });
    const records = await w.inbox("--records");
    expect(records.code).toBe(0);
    expect(records.out).toContain("A-1 ended (done)");
    expect(records.out).not.toContain("A-1 needs a look");
    expect(records.out).not.toContain("which key?");
    expect(
      JSON.parse((await w.inbox("--records", "--json")).out).messages.map(
        (m: { id: number }) => m.id,
      ),
    ).toEqual([record]);
    // Listing records acks nothing and changes no pending row.
    expect(w.store.pendingMessages(["tl:P"]).map((m) => m.id)).toEqual([tell, ask]);
    const pending = await w.inbox();
    expect(pending.out).toContain("A-1 needs a look");
    expect(pending.out).toContain("which key?");
    expect(pending.out).not.toContain("A-1 ended (done)");
  });

  test("--since lists only the records of the last minutes, newest first", async () => {
    const w = world();
    const send = (text: string) =>
      w.store.addDevdMessage({
        kind: "engineer-ended-done",
        type: "message",
        from: "devd",
        to: "tl:P",
        text,
      });
    send("old one");
    w.clock.advance(30 * MIN);
    send("new one");
    send("newer one");
    const all = await w.inbox("--records");
    expect(
      all.out
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => l.split("  ").at(-1)),
    ).toEqual(["newer one", "new one", "old one"]);
    const recent = await w.inbox("--records", "--since", "10");
    expect(recent.out).toContain("new one");
    expect(recent.out).not.toContain("old one");
    expect((await w.inbox("--since", "10")).code).toBe(2);
  });

  test("--wait does not return for a record", async () => {
    const w = world();
    w.store.addDevdMessage({
      kind: "engineer-ended-done",
      type: "message",
      from: "devd",
      to: "tl:P",
      text: "A-1 ended (done)",
    });
    const res = await w.inbox("--wait");
    expect(res).toEqual({ code: 0, out: "no messages\n", err: "" });
    w.store.close();
  });
});
