/** The TL picks a cost tier within the ceiling; the model of a run is fixed; a step-up follows the tiers. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  choiceRefusal,
  engineerStart,
  recordTierPick,
  spawnChoice,
} from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, launchModel } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { targetOf } from "../../../src/sessions/lifecycle.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { chooseStartModel } from "../../../src/sessions/start-model.ts";
import { tempDir } from "../../helpers/tmp.ts";

const H = "claude-haiku-5-5";
const S = "claude-sonnet-5-5";
const O = "claude-opus-5-5";
const CARD = LinearId.parse("MOX-1");

const tiers = {
  low: { claude: H },
  mid: { claude: S },
  high: { claude: O },
};
const configOf = (extra: object = {}) => Config.parse({ claude_model: S, tiers, ...extra });

const BIG = [
  "## Acceptance criteria",
  "",
  "C1 | kind: pre-merge | assert: one",
  "",
  "## Files",
  "",
  "src/a/x.ts, src/b/x.ts, src/c/x.ts, src/d/x.ts, src/e/x.ts, src/f/x.ts",
].join("\n");
const SMALL =
  "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: one\n\n## Files\n\nsrc/a/x.ts\n";

function openStore(text = BIG) {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.saveCardText({
    card_id: CARD,
    connection: "c",
    title: "Add a thing",
    description: text,
    saved_at: 1,
  });
  return { store, clock };
}

let n = 0;
function run(
  store: Store,
  clock: FakeClock,
  model: string,
  reason: "stop" | "blocked" | "done" | null,
  role: "engineer" | "tl" = "engineer",
) {
  n += 1;
  const id = `s${n}`;
  store.insertSession({
    session_id: id,
    name: role === "engineer" ? `eng:${CARD}` : `${role}:p`,
    role,
    card_id: role === "engineer" ? CARD : null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: clock.now(),
    launch_model: model,
    secret_hash: hashSessionSecret("sec"),
  });
  clock.advance(10);
  if (reason !== null) store.recordSessionExit(id, reason);
  clock.advance(10);
  return id;
}

describe("an override of the escalation cap with tiers", () => {
  test("it starts on the configured default model, not the suggested tier or a step up", () => {
    const { store, clock } = openStore(BIG);
    for (const model of [H, S, O]) run(store, clock, model, "stop");
    const config = configOf({ claude_model: H, max_tier: "high" });
    const refused = chooseStartModel(config, store, CARD);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.refusal).toContain("--override --reason");
    const start = chooseStartModel(config, store, CARD, undefined, undefined, true);
    expect(start.ok && start.model).toBe(H);
    expect(start.ok && start.escalation).toBeNull();
  });
});

describe("the TL's tier pick", () => {
  test("the session stores the pick, the reason and the suggestion", () => {
    const { store } = openStore();
    const config = configOf();
    const start = engineerStart({ role: "engineer", card: CARD }, config, store, {
      tier: { tier: "low", reason: "a plain rename" },
    });
    expect(start.ok).toBe(true);
    if (!start.ok) return;
    expect(start.value.model).toBe(H);
    recordTierPick(store, "sess-1", { role: "engineer", card: CARD }, start.value);
    const [stored] = store.eventsOfKind("engineer.tier");
    expect(stored?.data).toMatchObject({
      session: "sess-1",
      tier: "low",
      reason: "a plain rename",
      suggested: "mid",
    });
  });

  test("with no pick the run starts on the suggestion", () => {
    const { store } = openStore(SMALL);
    const start = engineerStart({ role: "engineer", card: CARD }, configOf(), store, undefined);
    expect(start.ok && start.value.tier).toEqual({ tier: "low", reason: null, suggested: "low" });
  });

  test("a spawn above max_tier is refused with a message that names the ceiling", () => {
    const pick: Parameters<typeof spawnChoice>[0] = { tier: "high", "tier-reason": "hard card" };
    const res = spawnChoice(pick, configOf());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("max_tier mid");
    expect(spawnChoice(pick, configOf({ max_tier: "high" })).ok).toBe(true);
  });

  test("a tier needs a reason", () => {
    const res = spawnChoice({ tier: "low" }, configOf());
    expect(res.ok).toBe(false);
  });
});

describe("--model with a raw model name", () => {
  function caller(role: string) {
    const { store, clock } = openStore();
    const id = run(store, clock, S, null, role === "tl" ? "tl" : "engineer");
    return { store, env: { DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: "sec" } };
  }

  test("is refused for an Engineer and for a TL", () => {
    for (const role of ["engineer", "tl"]) {
      const { store, env } = caller(role);
      expect(choiceRefusal({ model: S }, env, store)).toContain("owner only");
    }
  });

  test("is allowed for the owner; a TL may still pick a tier", () => {
    const { store, env } = caller("tl");
    expect(choiceRefusal({ model: S }, { HOME: "/x" }, store)).toBeNull();
    expect(choiceRefusal({ tier: { tier: "low", reason: "r" } }, env, store)).toBeNull();
  });
});

describe("a run keeps its model", () => {
  test("a resume after the tier mapping changed keeps the session's model", () => {
    const { store, clock } = openStore();
    const id = run(store, clock, S, "stop");
    const row = store.getSession(id);
    const target = row === null ? null : targetOf(row);
    expect(target).not.toBeNull();
    const moved = configOf({ tiers: { ...tiers, mid: { claude: "other-model" } } });
    const modelFor = launchModel(moved, store, "fallback");
    if (target !== null) expect(modelFor(target)).toBe(S);
  });

  test("a step-up happens at a new run, one tier up", () => {
    const { store, clock } = openStore();
    run(store, clock, H, "stop");
    const res = chooseStartModel(configOf(), store, CARD);
    expect(res.ok && res.model).toBe(S);
    expect(res.ok && res.escalation).toMatchObject({ from: H, to: S, reason: "stop" });
  });

  test("a step-up stops at the ceiling", () => {
    const { store, clock } = openStore();
    run(store, clock, S, "stop");
    const res = chooseStartModel(configOf(), store, CARD);
    expect(res.ok && res.model).toBe(S);
    expect(res.ok && res.escalation).toBeNull();
    const high = configOf({ max_tier: "high" });
    const up = chooseStartModel(high, store, CARD);
    expect(up.ok && up.model).toBe(O);
  });

  test("a run on a model that is in no tier cannot step up", () => {
    const { store, clock } = openStore();
    run(store, clock, "claude-haiku-4-5-20251001", "stop");
    const res = chooseStartModel(configOf(), store, CARD);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.refusal).toContain("unknown-tier");
  });

  test("an owner's raw model name stays inside the tiers and the ceiling", () => {
    const { store } = openStore();
    const named = (model: string, extra: object = {}) =>
      chooseStartModel(configOf(extra), store, CARD, model);
    expect(named(S).ok).toBe(true);
    const above = named(O);
    expect(above.ok).toBe(false);
    if (!above.ok) expect(above.refusal).toContain("max_tier mid");
    expect(named(O, { max_tier: "high" }).ok).toBe(true);
    const unknown = named("claude-haiku-4-5-20251001");
    expect(unknown.ok).toBe(false);
  });
});
