import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = "MOX-1";
const T1 = { title: "t", description: "one" };
const T2 = { title: "t", description: "two" };

async function rig(running = true) {
  const mod = await import("../../../src/tick/card-rev.ts").catch(() => null);
  expect(mod?.recordCardEdit).toBeDefined();
  if (!mod) throw new Error("card-rev module missing");
  const s = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!s.ok) throw new Error(s.error.kind);
  const store = s.value;
  if (running)
    store.insertSession({
      session_id: "s1",
      name: `eng:${CARD}`,
      role: "engineer",
      card_id: CARD,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: CARD,
      cwd: "/w",
      status: "running",
      started_at: 1_000,
    });
  const tick = () => mod.tellStaleReaders({ store });
  /** A card edit as `editCard` makes it: the saved text first, then the record of the edit. */
  const edit = (text: typeof T1, before: typeof T1 | null) => {
    store.saveCardText({
      card_id: CARD,
      connection: "c",
      title: text.title,
      description: text.description,
      saved_at: 1,
    });
    return mod.recordCardEdit(store, CARD, text, before);
  };
  const inbox = () => store.pendingMessages([`eng:${CARD}`]);
  return { mod, store, tick, inbox, edit };
}

describe("the tick tells a running Engineer to reread a changed card", () => {
  test("a newer card stamp gets one tell, and a second tick none", async () => {
    const { mod, store, tick, inbox, edit } = await rig();
    mod.recordEngineerRead(store, CARD);
    edit(T2, T1);
    tick();
    tick();
    const sent = inbox();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to_addr).toBe(`eng:${CARD}`);
    expect(sent[0]?.text).toContain(`devd card show ${CARD} --body`);
  });

  test("a second edit gets a second tell", async () => {
    const { mod, store, tick, inbox, edit } = await rig();
    mod.recordEngineerRead(store, CARD);
    edit(T1, null);
    tick();
    edit(T2, T1);
    tick();
    expect(inbox()).toHaveLength(2);
  });

  test("after the Engineer rereads, no tell is sent", async () => {
    const { mod, store, tick, inbox, edit } = await rig();
    mod.recordEngineerRead(store, CARD);
    edit(T2, T1);
    mod.recordEngineerRead(store, CARD);
    expect(mod.engineerRevision(store, CARD)).toBe(1);
    tick();
    expect(inbox()).toHaveLength(0);
  });

  test("a card with no running Engineer gets no tell", async () => {
    const { store, tick, inbox, edit } = await rig(false);
    edit(T2, T1);
    tick();
    expect(inbox()).toHaveLength(0);
    expect(store.pendingMessages([`eng:${CARD}`])).toHaveLength(0);
  });
});

describe("the revision stamp", () => {
  test("changed text raises it and the same text does not", async () => {
    const { mod, store, edit } = await rig();
    expect(edit(T1, null)).toBe(true);
    expect(edit(T1, T1)).toBe(false);
    expect(edit(T2, T1)).toBe(true);
    expect(mod.cardRevision(store, CARD)).toBe(2);
  });

  test("text equal to the text before the first edit is no change", async () => {
    const { mod, store } = await rig();
    expect(mod.recordCardEdit(store, CARD, T1, T1)).toBe(false);
    expect(mod.cardRevision(store, CARD)).toBe(0);
  });
});
