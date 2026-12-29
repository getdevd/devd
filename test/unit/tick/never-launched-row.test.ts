/** A row that never launched an Engineer is not an Engineer: it blocks nothing and hides nothing. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { chooseStartModel } from "../../../src/sessions/start-model.ts";
import { hasEngineer } from "../../../src/tick/finish.ts";
import { criterionRecord } from "../../helpers/criteria.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = "MOX-1";
const H = "claude-haiku-5-5";
const S = "claude-sonnet-5-5";
const O = "claude-opus-5-5";

const tables = {
  table: Config.parse({
    claude_model: S,
    models: { engineer: { default: S, bug: { small: H, medium: S, large: O } } },
  }),
  tiers: Config.parse({
    claude_model: S,
    tiers: { low: { claude: H }, mid: { claude: S }, high: { claude: O } },
    max_tier: "high",
  }),
};

function open() {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.saveCardText({
    card_id: CARD,
    connection: "c",
    title: "Crash on start",
    description: `## Goal\n\nFix.\n\n## Acceptance criteria\n\n${criterionRecord(1, "c1")}\n`,
    saved_at: 1,
  });
  return { store, clock };
}

let n = 0;
type Row = {
  status: "running" | "gone";
  handle: string;
  reason?: "idle" | "stop" | null;
  model?: string;
};
/** One Engineer row, 10 ms long; the clock moves past it. */
function row(store: Store, clock: FakeClock, r: Row) {
  n += 1;
  const id = `s${n}`;
  store.insertSession({
    session_id: id,
    name: `eng:${CARD}`,
    role: "engineer",
    card_id: CARD,
    project: "p",
    machine: "w1",
    runtime: "remote",
    handle: r.handle,
    cwd: "/x",
    status: "running",
    started_at: clock.now(),
    ...(r.model === undefined ? {} : { launch_model: r.model }),
  });
  clock.advance(10);
  if (r.status === "gone") store.recordSessionExit(id, r.reason ?? null);
  clock.advance(10);
  return id;
}
const never = (store: Store, clock: FakeClock) =>
  row(store, clock, { status: "gone", handle: "pending" });

describe("hasEngineer", () => {
  test("a gone row with handle pending is not an Engineer", () => {
    const { store, clock } = open();
    never(store, clock);
    expect(hasEngineer({ store }, CARD)).toBe(false);
  });

  test("a running reserved row, and a gone row with a real handle, still count", () => {
    const a = open();
    row(a.store, a.clock, { status: "running", handle: "pending" });
    expect(hasEngineer({ store: a.store }, CARD)).toBe(true);
    const b = open();
    row(b.store, b.clock, { status: "gone", handle: "h1" });
    expect(hasEngineer({ store: b.store }, CARD)).toBe(true);
  });
});

/** Loaded inside the tests, so a base without the export fails by assertion. */
async function recoverableOf(store: Store) {
  const mod = await import("../../../src/tick/recover.ts");
  expect(typeof mod.recoverable).toBe("function");
  return mod.recoverable({ store }, "p", CARD);
}

describe("recoverable", () => {
  const park = (store: Store) =>
    store.appendEvent("card.parked", {
      card: CARD,
      project: "p",
      reason: "no progress",
      by: "tick",
      until: null,
      cause: "no-progress",
    });

  test("a parked card whose latest row never launched is not resumed", async () => {
    const { store, clock } = open();
    never(store, clock);
    park(store);
    expect(await recoverableOf(store)).toBeNull();
  });

  test("an idle row before the never-launched row is the one to resume", async () => {
    const { store, clock } = open();
    const idle = row(store, clock, { status: "gone", handle: "h1", reason: "idle" });
    never(store, clock);
    expect((await recoverableOf(store))?.session.session_id).toBe(idle);
  });

  test("an idle row alone is the one to resume", async () => {
    const { store, clock } = open();
    const idle = row(store, clock, { status: "gone", handle: "h1", reason: "idle" });
    expect((await recoverableOf(store))?.session.session_id).toBe(idle);
  });
});

describe("the start model", () => {
  for (const [path, config] of Object.entries(tables)) {
    test(`${path}: two never-launched rows give the base model H and no escalation`, () => {
      const { store, clock } = open();
      never(store, clock);
      never(store, clock);
      const res = chooseStartModel(config, store, LinearId.parse(CARD), undefined);
      expect(res).toMatchObject({ ok: true, model: H, escalation: null });
    });

    test(`${path}: a never-launched row after a failed run keeps the step up`, () => {
      const { store, clock } = open();
      // The base model of this card is H; its one real run on H failed a verify.
      row(store, clock, { status: "gone", handle: "h1", model: H });
      store.appendEvent("verify.failed", { card: CARD });
      clock.advance(10);
      never(store, clock);
      const res = chooseStartModel(config, store, LinearId.parse(CARD), undefined);
      expect(res).toMatchObject({
        ok: true,
        model: S,
        escalation: { from: H, to: S, reason: "failed-verify" },
      });
    });

    test(`${path}: a never-launched row after the failed run does not add a failure`, () => {
      const { store, clock } = open();
      row(store, clock, { status: "gone", handle: "h1", model: H });
      store.appendEvent("verify.failed", { card: CARD });
      clock.advance(10);
      never(store, clock);
      never(store, clock);
      never(store, clock);
      // One failed run and three rows that never launched: the cap is far, so a start is allowed.
      const res = chooseStartModel(config, store, LinearId.parse(CARD), undefined);
      expect(res.ok).toBe(true);
    });
  }
});
