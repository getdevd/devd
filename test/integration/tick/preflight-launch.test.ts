/**
 * The pre-launch check runs each `run:` command of a card once, in a real shell with the real
 * environment, before an Engineer may start. Its verdicts come from real exit codes and stderr.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { meetOwnerNeed, unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { childEnv } from "../../helpers/env.ts";
import { killGroupQuietly } from "../../helpers/proc.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(60_000);

const card = (...runs: string[]): string =>
  `## Acceptance criteria\n\n${runs
    .map((r, i) => `C${i + 1} | kind: pre-merge | run: \`${r}\` | assert: check ${i + 1}\n`)
    .join("\n")}`;

const need = (v: string) =>
  `test -n "$${v}" || { echo "missing environment variable ${v}" >&2; exit 78; }; test -f ./nope`;

/** The module is loaded inside the test, so a base without it fails by assertion. */
async function load() {
  const mod = await import("../../../src/tick/preflight.ts").catch(() => null);
  expect(mod?.preflightAdmits).toBeDefined();
  if (mod === null) throw new Error("no preflight module");
  return mod;
}

/** Stores the text of MOX-1 with a spec PASS, as a card that reached the pre-start check has. */
function seedCard(store: Store, text: string): void {
  store.saveCardText({
    card_id: "MOX-1",
    connection: "c",
    title: "t",
    description: text,
    saved_at: 1,
  });
  store.applySpecVerdict("MOX-1", store.cardState("MOX-1")?.text_rev ?? 0, "PASS");
}

const failedReviews = (store: Store) =>
  store.specReviewsForCard("MOX-1").filter((x) => x.verdict === "FAIL");

async function rig(extra: Record<string, string> = {}) {
  const home = tempDir();
  const repo = tempDir();
  const { preflightAdmits, runningPreflights } = await load();
  const store = Store.open(join(home, "devd.db"), realClock);
  if (!store.ok) throw new Error("store");
  const told: string[][] = [];
  const env: Record<string, string> = childEnv(home, extra);
  const ctx = {
    env,
    store: store.value,
    life: { clock: realClock },
    // A run here is a real shell child: the launch of a unit is not under test.
    preflightSeams: { platform: "darwin" },
    tell: async (argv: readonly string[]) => {
      told.push([...argv]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    failed: false,
    tally: {
      rows: 0,
      acted: 0,
      flags: 0,
      notices: 0,
      errors: 0,
      errorEvents: 0,
      unreachable: [],
      flagKeys: [],
    },
  };
  const admits = (text: string, busy = 0, limit = 1, waitMs = 10_000) =>
    preflightAdmits(ctx, "p", repo, "MOX-1", text, limit, busy, waitMs);
  const events = (kind: string) => store.value.eventsOfKind(kind);
  return { ctx, runningPreflights, env, home, store: store.value, told, admits, events };
}

test("missing access of several checks raises one need that names all of it", async () => {
  const r = await rig();
  const text = card(need("PF_VAR_A"), need("PF_VAR_B"));
  expect(await r.admits(text)).toBe(false);
  expect(await r.admits(text)).toBe(false);
  const added = r.events("owner_need.added");
  expect(added).toHaveLength(1);
  expect(String(added[0]?.data.what)).toContain("PF_VAR_A");
  expect(String(added[0]?.data.what)).toContain("PF_VAR_B");
  expect(String(added[0]?.data.what)).toContain("MOX-1");
});

test("a met need becomes a standing decision and the card starts once its checks fail by assertion", async () => {
  const r = await rig();
  const text = card(need("PF_VAR_A"), need("PF_VAR_B"));
  expect(await r.admits(text)).toBe(false);
  const [n] = unmetOwnerNeeds(r.store);
  expect(meetOwnerNeed(r.store, n?.id ?? 0, "owner")).toBe(true);
  r.env.PF_VAR_A = "a";
  r.env.PF_VAR_B = "b";
  expect(await r.admits(text)).toBe(true);
  const decisions = readFileSync(join(r.home, ".devd", "decisions.md"), "utf8");
  expect(decisions).toContain("preflight-access[PF_VAR_A]");
  // A second card with the same access asks nothing.
  expect(await r.admits(card(need("PF_VAR_A"), "test -f ./nope"))).toBe(true);
  expect(r.events("owner_need.added")).toHaveLength(1);
});

test("a check that already passes stores one failed review and blocks the card", async () => {
  const r = await rig();
  const text = card("true");
  seedCard(r.store, text);
  expect(await r.admits(text)).toBe(false);
  expect(await r.admits(text)).toBe(false);
  r.env.UNRELATED = "1";
  expect(await r.admits(text)).toBe(false);
  expect(r.told).toHaveLength(0);
  expect(failedReviews(r.store)).toHaveLength(1);
  expect(failedReviews(r.store)[0]?.reply).toContain("cannot prove the change");
  expect(failedReviews(r.store)[0]?.reply).toContain("criterion 1");
});

test("a changed card text gets its own preflight", async () => {
  const r = await rig();
  expect(await r.admits(card("true"))).toBe(false);
  expect(await r.admits(card("test -f ./nope"))).toBe(true);
  expect(r.events("preflight.result").map((e) => e.data.verdict)).toEqual(["passes", "ready"]);
});

test("a card with no run command starts with no preflight", async () => {
  const r = await rig();
  expect(
    await r.admits("## Acceptance criteria\n\nC1 | kind: pre-merge | assert: it works\n"),
  ).toBe(true);
  expect(r.events("preflight.started")).toHaveLength(0);
});

test("a busy verifier slot holds the preflight", async () => {
  const r = await rig();
  expect(await r.admits(card("test -f ./nope"), 1, 1)).toBe(false);
  expect(r.events("preflight.started")).toHaveLength(0);
  expect(r.runningPreflights(r.ctx)).toBe(0);
});

test("a slow run holds a slot and a second card waits", async () => {
  const r = await rig();
  const gate = join(r.home, "gate");
  // The run ends by itself after 30 s even if the test fails before it opens the gate.
  const slow = card(
    `i=0; until test -e ${gate} || test $i -ge 600; do sleep 0.05; i=$((i+1)); done; test -f ./nope`,
  );
  try {
    expect(await r.admits(slow, 0, 1, 300)).toBe(false);
    expect(r.runningPreflights(r.ctx)).toBe(1);
    expect(await r.admits(card("test -f ./nope2"))).toBe(false);
    expect(r.events("preflight.started")).toHaveLength(1);
    writeFileSync(gate, "go");
    expect(await r.admits(slow, 0, 1, 5_000)).toBe(true);
    expect(r.runningPreflights(r.ctx)).toBe(0);
  } finally {
    // Release the child and end its whole process group, whatever the test did.
    writeFileSync(gate, "go");
    for (const e of r.events("preflight.started")) {
      killGroupQuietly(Number(e.data.pid));
    }
  }
});

test("a passing check stores its failed review once over later passes", async () => {
  const r = await rig();
  seedCard(r.store, card("true"));
  expect(await r.admits(card("true"))).toBe(false);
  expect(await r.admits(card("true"))).toBe(false);
  expect(await r.admits(card("true"))).toBe(false);
  expect(r.told).toHaveLength(0);
  expect(failedReviews(r.store)).toHaveLength(1);
});

test("an access failure that a standing decision grants still blocks and asks nothing", async () => {
  const r = await rig();
  const text = card(need("PF_VAR_A"));
  expect(await r.admits(text)).toBe(false);
  const [n] = unmetOwnerNeeds(r.store);
  meetOwnerNeed(r.store, n?.id ?? 0, "owner");
  // The variable is still unset: the check cannot run, so the card does not start.
  expect(await r.admits(text)).toBe(false);
  expect(r.events("owner_need.added")).toHaveLength(1);
});

test("an earlier command that already passes is not hidden by a later failing command", async () => {
  const r = await rig();
  const text =
    "## Acceptance criteria\n\nC1 | kind: pre-merge | run: `true` | assert: x\n   run: `true` `test -f ./nope`\n   pass: ok\n";
  seedCard(r.store, text);
  expect(await r.admits(text)).toBe(false);
  expect(failedReviews(r.store)).toHaveLength(1);
  expect(r.told).toHaveLength(0);
});

test("an earlier command that lacks access is not hidden by the last command", async () => {
  const r = await rig();
  const first = 'echo "missing environment variable PF_VAR_A" >&2; exit 78';
  const text = `## Acceptance criteria\n\nC1 | kind: pre-merge | run: \`${first}\` \`test -f ./nope\` | assert: x\n`;
  expect(await r.admits(text)).toBe(false);
  expect(r.events("owner_need.added")).toHaveLength(1);
});
