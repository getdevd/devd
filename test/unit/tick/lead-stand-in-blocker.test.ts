/** With no tech lead, a card blocker is held by em from its opening; with one, the routes stay. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { standInAddresses } from "../../../src/core/stand-in.ts";
import { Store } from "../../../src/core/store.ts";
import { answerBlocker, openBlocker } from "../../../src/tick/blocker.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import { repairable } from "../../../src/tick/groom-state.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const base = { projects: { p: { repo: "/r/p", connection: "c" } } };
const alone = loose<Config>(base);
const withMachines = loose<Config>({ ...base, machines: { hq: { slots: 2 } } });

function world(config: Config) {
  const clock = new FakeClock(START);
  const opened = Store.openAt(join(tempDir(), "d.db"), config, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const ctx = loose<TickCtx>({
    config,
    env: {},
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: { errors: 0, errorEvents: 0 },
    seams: { originCheck: async () => "still wrong" },
  });
  const open = (holder?: string, cause = "spec-review.origin") =>
    openBlocker(store, {
      card: "A-1",
      project: "p",
      cause,
      detail: "detail",
      remedy: { kind: "card-edit", text: "remove x" },
      check: { kind: "origin" },
      ...(holder === undefined ? {} : { holder }),
    }).blocker;
  const pass = async () => {
    clock.advance(MIN);
    await blockerPass(ctx);
  };
  const em = () => store.messagesOf(["em"]).filter((m) => m.message_kind === "blocker-em");
  const tl = () => store.messagesOf(["tl:p"]).filter((m) => m.message_kind === "blocker-tl");
  return { store, open, pass, em, tl };
}

describe("on a one-machine install", () => {
  test("a new blocker has em as holder and the deadline of em, also when the lead is named", () => {
    const w = world(alone);
    const first = w.open();
    expect(first).toMatchObject({ owner: "em", deadline_at: START + 24 * 60 * MIN });
    const named = w.open("tl:p", "verifier.checkout-missing");
    expect(named).toMatchObject({ owner: "em", deadline_at: START + 24 * 60 * MIN });
    const opened = w.store.eventsOfKind("blocker.opened");
    expect(opened.map((e) => e.data.holder)).toEqual(["em", "em"]);
  });

  test("two passes store one blocker-em message and none for the TL", async () => {
    const w = world(alone);
    const b = w.open();
    await w.pass();
    await w.pass();
    expect(w.em()).toHaveLength(1);
    expect(w.store.countBlockerMessages(b.id)).toBe(1);
    expect(w.tl()).toHaveLength(0);
  });

  test("an answered blocker whose check still fails stays with em; the TL gets nothing", async () => {
    const w = world(alone);
    const b = w.open();
    await w.pass();
    expect(answerBlocker(w.store, b.id, "do it")).toBeNull();
    await w.pass();
    await w.pass();
    expect(w.store.getBlocker(b.id)).toMatchObject({ owner: "em", state: "open" });
    expect(w.tl()).toHaveLength(0);
    expect(w.em()).toHaveLength(1);
  });

  test("a spec review blocker with a card edit is repairable until it is sent", async () => {
    const w = world(alone);
    const b = w.open();
    const standIn = standInAddresses(alone);
    expect(repairable(b, "p", standIn)).toBe(true);
    expect(repairable(b, "p")).toBe(false);
    await w.pass();
    const sent = w.store.getBlocker(b.id);
    if (sent === null) throw new Error("blocker");
    expect(repairable(sent, "p", standIn)).toBe(false);
  });
});

describe("on an install with machines", () => {
  test("the holder is the TL and the passes act as before", async () => {
    const w = world(withMachines);
    const b = w.open();
    expect(b).toMatchObject({ owner: "tl:p", deadline_at: START + 30 * MIN });
    expect(repairable(b, "p", standInAddresses(withMachines))).toBe(true);
    await w.pass();
    await w.pass();
    expect(w.tl()).toHaveLength(1);
    expect(w.em()).toHaveLength(0);
  });
});
