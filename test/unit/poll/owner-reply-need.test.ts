import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { addOwnerNeed, cardOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { readOwnerReplies } from "../../../src/poll/owner-reply.ts";
import { reply, ScriptedOwnerTransport } from "../../helpers/scripted-owner-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world() {
  const home = tempDir();
  mkdirSync(join(home, "locks"));
  const opened = Store.open(join(home, "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const transport = new ScriptedOwnerTransport();
  const need = (card: string) =>
    addOwnerNeed(store, { card, what: "x", env: null, machine: "hq", project: null, by: "eng" });
  const blocked = (card: string) => {
    const m = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "owner",
      text: `BLOCKED: ${card}`,
    });
    store.appendEvent("owner.push", { message: m, telegram: 700 });
  };
  const run = async (text: string, replyTo: number | null) => {
    transport.deliver(reply(1, { text, replyTo }));
    await readOwnerReplies({
      store,
      clock: new FakeClock(1_800_000_000_000),
      config: { owner_push: { transport_url: "http://owner.test" } },
      env: {},
      lockDir: join(home, "locks"),
      warn: () => {},
      transport,
    });
  };
  const chat = () => store.messagesOf(["em"]).filter((m) => m.from_addr === "poll");
  return { store, need, blocked, run, chat };
}

describe("owner chat meets a need", () => {
  test("a message that names the card meets its one need", async () => {
    const w = world();
    const id = w.need("MOX-1");
    await w.run("Granted MOX-1", null);
    expect(cardOwnerNeeds(w.store, "MOX-1")).toEqual([]);
    expect(w.store.eventsOfKind("owner_need.met").map((e) => e.data.need)).toEqual([id]);
  });

  test("a reply to the BLOCKED message meets the need", async () => {
    const w = world();
    w.need("MOX-1");
    w.blocked("MOX-1");
    await w.run("Granted", 700);
    expect(cardOwnerNeeds(w.store, "MOX-1")).toEqual([]);
  });

  test("a reply to a BLOCKED message meets only its subject card", async () => {
    const w = world();
    w.need("MOX-1");
    w.need("MOX-2");
    w.blocked("MOX-1 waits, after MOX-2");
    await w.run("Granted", 700);
    expect(cardOwnerNeeds(w.store, "MOX-1")).toEqual([]);
    expect(cardOwnerNeeds(w.store, "MOX-2")).toHaveLength(1);
  });

  test("two needs: none is met and the chat lists both ids", async () => {
    const w = world();
    const a = w.need("MOX-1");
    const b = w.need("MOX-1");
    w.blocked("MOX-1");
    await w.run("Granted MOX-1", 700);
    expect(cardOwnerNeeds(w.store, "MOX-1")).toHaveLength(2);
    const text = w.chat().at(-1)?.text ?? "";
    expect(text).toContain(String(a));
    expect(text).toContain(String(b));
    await w.run("Granted", 700);
    expect(cardOwnerNeeds(w.store, "MOX-1")).toHaveLength(2);
  });

  test("a message that names no held card meets nothing", async () => {
    const w = world();
    w.need("MOX-1");
    await w.run("Granted MOX-2", null);
    await w.run("Granted", null);
    expect(cardOwnerNeeds(w.store, "MOX-1")).toHaveLength(1);
  });
});
