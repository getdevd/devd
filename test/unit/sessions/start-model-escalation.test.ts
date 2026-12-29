/** The Engineer's start model by card type and size, and one step up after a failed run. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, describeConfigError, loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { targetOf } from "../../../src/sessions/lifecycle.ts";
import { criterionRecord } from "../../helpers/criteria.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loaded inside the tests, so a base without the module fails by assertion. */
async function choose(store: Store, card: string, named?: string) {
  const mod = await import("../../../src/sessions/start-model.ts").catch(() => null);
  expect(mod?.chooseStartModel).toBeDefined();
  if (mod === null) throw new Error("the start-model module is missing");
  return mod.chooseStartModel(configOf(), store, LinearId.parse(card), named);
}

const H = "claude-haiku-5-5";
const S = "claude-sonnet-5-5";
const O = "claude-opus-5-5";
const CARD = LinearId.parse("MOX-1");

const configOf = () =>
  Config.parse({
    claude_model: S,
    models: {
      engineer: {
        default: S,
        bug: { small: H, medium: S, large: O },
      },
    },
  });

/** Loaded inside the tests, so a base without the classifier fails by assertion. */
async function sections() {
  const mod = await import("../../../src/core/card-sections.ts");
  expect(typeof mod.cardSizeOf).toBe("function");
  expect(typeof mod.cardTypeOf).toBe("function");
  return mod;
}

const crit = (n: number, tag = "") =>
  Array.from({ length: n }, (_, i) => criterionRecord(i + 1, `${tag}c${i + 1}`)).join("\n");
const body = (criteria: string, files = "none") =>
  `## Goal\n\nFix the crash.\n\n## Acceptance criteria\n\n${criteria}\n\n## Files\n\n${files}\n`;

describe("the size of a card", () => {
  test("10 plain criteria are medium; the same 10 tagged post-deploy or e2e are small", async () => {
    const { cardSizeOf } = await sections();
    expect(cardSizeOf(body(crit(10)))).toBe("medium");
    expect(cardSizeOf(body(crit(10, "[post-deploy] ")))).toBe("small");
    expect(cardSizeOf(body(crit(10, "[e2e] ")))).toBe("small");
    expect(cardSizeOf(body(crit(10, "[pre-merge] ")))).toBe("medium");
    expect(cardSizeOf(body(crit(10, "[unit] ")))).toBe("medium");
  });

  test("the size picks the model: medium for plain, pre-merge and unit; small for proof runs", async () => {
    const want: readonly [string, string][] = [
      ["", S],
      ["[pre-merge] ", S],
      ["[unit] ", S],
      ["[post-deploy] ", H],
      ["[e2e] ", H],
    ];
    for (const [tag, model] of want) {
      const { store } = openStore();
      withText(store, crit(10, tag));
      expect((await pick(store))?.model).toBe(model);
    }
  });

  test("a path outside the Files section is not in the touch list", async () => {
    const { touchListOf } = await sections();
    const text = `## Goal\n\nEdit src/a.ts and src/b.ts.\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: c in src/c.ts\n\n## Files\n\n- \`src/d.ts\`\n`;
    expect(touchListOf(text)).toEqual(["src/d.ts"]);
  });

  test("the touch list adds to the count", async () => {
    const { cardSizeOf } = await sections();
    const files = Array.from({ length: 9 }, (_, i) => `- \`src/f${i}.ts\``).join("\n");
    expect(cardSizeOf(body(crit(2), files))).toBe("large");
  });

  test("a bug card of 2 plain and 10 post-deploy criteria launches the small model", async () => {
    const { cardSizeOf, cardTypeOf } = await sections();
    const text = body(`${crit(2)}\n${crit(10, "[post-deploy] ")}`);
    expect(cardTypeOf("Crash on start", text)).toBe("bug");
    expect(cardSizeOf(text)).toBe("small");
    const { store } = openStore();
    withText(store, `${crit(2)}\n${crit(10, "[post-deploy] ")}`);
    expect((await pick(store))?.model).toBe(H);
  });
});

function openStore(): { store: Store; clock: FakeClock } {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return { store: opened.value, clock };
}

let n = 0;
/** One earlier run of the card: a session row that ended with `reason`. */
function run(store: Store, clock: FakeClock, model: string, reason: "stop" | "blocked" | "done") {
  n += 1;
  store.insertSession({
    session_id: `s${n}`,
    name: `eng:${CARD}`,
    role: "engineer",
    card_id: CARD,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: clock.now(),
    launch_model: model,
  });
  clock.advance(10);
  store.recordSessionExit(`s${n}`, reason);
  clock.advance(10);
}

function withText(store: Store, criteria = crit(2)) {
  store.saveCardText({
    card_id: CARD,
    connection: "c",
    title: "Crash on start",
    description: body(criteria),
    saved_at: 1,
  });
}

async function pick(store: Store, named?: string) {
  const res = await choose(store, CARD, named);
  expect(res.ok).toBe(true);
  return res.ok ? res : null;
}

describe("the start model", () => {
  test("a small bug card starts on the first model of the table", async () => {
    const { store } = openStore();
    withText(store);
    expect((await pick(store))?.model).toBe(H);
  });

  const REASONS: readonly ("stop" | "blocked")[] = ["stop", "blocked"];
  for (const reason of REASONS) {
    test(`a run that ended by ${reason} makes the next run one step up`, async () => {
      const { store, clock } = openStore();
      withText(store);
      run(store, clock, H, reason);
      const res = await pick(store);
      expect(res?.model).toBe(S);
      expect(res?.escalation?.to).toBe(S);
    });
  }

  test("a run with a failed verify makes the next run one step up", async () => {
    const { store, clock } = openStore();
    withText(store);
    n += 1;
    store.insertSession({
      session_id: `s${n}`,
      name: `eng:${CARD}`,
      role: "engineer",
      card_id: CARD,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: clock.now(),
      launch_model: H,
    });
    clock.advance(5);
    store.appendEvent("verify.failed", { card: CARD });
    clock.advance(5);
    store.recordSessionExit(`s${n}`, null);
    const res = await pick(store);
    expect(res?.model).toBe(S);
    expect(res?.escalation?.reason).toBe("failed-verify");
  });

  test("a run that ended done does not move the model", async () => {
    const { store, clock } = openStore();
    withText(store);
    run(store, clock, O, "done");
    const res = await pick(store);
    expect(res?.model).toBe(H);
    expect(res?.escalation).toBeNull();
  });

  test("after three failed runs the next start is refused", async () => {
    const { store, clock } = openStore();
    withText(store);
    run(store, clock, H, "stop");
    run(store, clock, S, "blocked");
    run(store, clock, O, "stop");
    const res = await choose(store, CARD);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.refusal).toContain("escalation-cap");
  });

  test("failed runs at the top of the model order count toward the cap", async () => {
    const { store, clock } = openStore();
    withText(store, crit(5));
    run(store, clock, S, "stop");
    expect((await pick(store))?.model).toBe(O);
    run(store, clock, O, "stop");
    expect((await pick(store))?.model).toBe(O);
    run(store, clock, O, "stop");
    const res = await choose(store, CARD);
    expect(res.ok).toBe(false);
  });

  test("a step up never moves the model down", async () => {
    const { store, clock } = openStore();
    withText(store);
    run(store, clock, O, "blocked");
    expect((await pick(store))?.model).toBe(O);
  });

  test("a refused start tells the TL", async () => {
    const mod = await import("../../../src/cli/spawn.ts");
    expect(mod.engineerStart).toBeDefined();
    const { store, clock } = openStore();
    withText(store);
    run(store, clock, H, "stop");
    run(store, clock, S, "stop");
    run(store, clock, O, "stop");
    const res = mod.engineerStart({ role: "engineer", card: CARD }, configOf(), store, undefined);
    expect(res.ok).toBe(false);
    expect(store.eventsOfKind("engineer.handoff").map((e) => e.data.card)).toEqual([CARD]);
  });

  test("--model wins over the table, and the next run is one step above it", async () => {
    const { store, clock } = openStore();
    withText(store);
    expect((await pick(store, S))?.model).toBe(S);
    run(store, clock, S, "stop");
    expect((await pick(store))?.model).toBe(O);
  });

  test("a resume, a restart and a tick keep the launch model of the row", async () => {
    expect((await choose(openStore().store, CARD)).ok).toBe(true);
    const { store, clock } = openStore();
    withText(store);
    run(store, clock, O, "stop");
    const row = store.sessionsNamed(`eng:${CARD}`)[0];
    expect(row).toBeDefined();
    if (row === undefined) return;
    const target = targetOf(row);
    expect(target !== null && target.role === "engineer" ? target.model : null).toBe(O);
    expect(store.eventsOfKind("engineer.escalated")).toHaveLength(0);
  });
});

describe("an old key by criteria count", () => {
  test("is refused with the old and the new key", async () => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, JSON.stringify({ claude_model: S, models: { engineer: { "1-3": H } } }));
    const res = loadConfig(path);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      const text = describeConfigError(res.error);
      expect(text).toContain("1-3");
      expect(text).toContain("models.engineer.<type>.<size>");
    }
  });
});
