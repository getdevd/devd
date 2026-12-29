/**
 * With `tick.preflight_all_paths` the pre-launch check records a result for every card text, starts
 * its run as a transient unit, records a run that dies, and reads the project's test kit before it
 * asks the owner. The launch and the unit liveness are recording seams; the store and the kit
 * files are real, and the clock is fake.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { addOwnerNeed, meetOwnerNeed } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { type PreflightSeams, preflightAdmits } from "../../../src/tick/preflight.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const card = (...runs: string[]): string =>
  `## Acceptance criteria\n\n${runs
    .map((r, i) => `C${i + 1} | kind: pre-merge | run: \`${r}\` | assert: check ${i + 1}\n`)
    .join("\n")}`;

const PROSE =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: run: the page shows the total\n   pass: ok\n";

const kitPath = (env: Record<string, string>, name: string): string =>
  join(env.HOME ?? "", ".devd", "kits", `${name}.json`);

type Launch = { unit: string; args: readonly string[]; env: Record<string, string> };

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

function rig(extra: Record<string, string> = {}) {
  const home = tempDir();
  const repo = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error("store");
  const told: string[][] = [];
  const launches: Launch[] = [];
  const state = { active: false, reach: true };
  const seams: PreflightSeams = {
    launch: (r) => {
      launches.push({ unit: r.unit, args: r.args, env: { ...r.env } });
      return true;
    },
    active: () => state.active,
    reach: async () => state.reach,
  };
  const env: Record<string, string> = childEnv(home, extra);
  const ctx = {
    env,
    store: store.value,
    life: { clock },
    preflightSeams: seams,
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
  const admits = (project: string, id: string, text: string, kit: string | null = null) =>
    preflightAdmits(ctx, project, repo, id, text, 1, 0, 0, { kit });
  const events = (kind: string) => store.value.eventsOfKind(kind);
  /** Plays the end of the run of the card: the exit code and stderr of its one command. */
  const finish = (id: string, code: number, stderr: string) => {
    const started = events("preflight.started").findLast((e) => e.data.card === id);
    const dir = String(started?.data.dir);
    writeFileSync(join(dir, "1-0.code"), `${code}\n`);
    writeFileSync(join(dir, "1-0.err"), stderr);
    writeFileSync(join(dir, "done"), "");
    return dir;
  };
  const writeKit = (name: string, resources: unknown[]) => {
    mkdirSync(join(home, ".devd", "kits"), { recursive: true });
    writeFileSync(kitPath(env, name), JSON.stringify({ environment: name, resources }));
  };
  return {
    ctx,
    env,
    home,
    store: store.value,
    told,
    launches,
    state,
    admits,
    events,
    finish,
    writeKit,
  };
}

test("a card with no runnable check gets one no-checks result", async () => {
  const r = rig();
  expect(await r.admits("p", "MOX-1", PROSE)).toBe(true);
  expect(await r.admits("p", "MOX-1", PROSE)).toBe(true);
  const results = r.events("preflight.result");
  expect(results).toHaveLength(1);
  expect(results[0]?.data).toMatchObject({ card: "MOX-1", verdict: "no-checks", project: "p" });
  expect(r.launches).toHaveLength(0);
});

test("the run is one transient unit, and a live unit is not started again", async () => {
  const r = rig();
  const text = card("test -f ./nope");
  expect(await r.admits("p", "MOX-1", text)).toBe(false);
  expect(r.launches).toHaveLength(1);
  const call = r.launches[0];
  expect(call?.args.slice(0, 3)).toEqual(["--user", "--unit", call?.unit ?? ""]);
  const started = r.events("preflight.started");
  expect(started).toHaveLength(1);
  expect(started[0]?.data).toMatchObject({ unit: call?.unit, project: "p" });
  expect(readFileSync(join(String(started[0]?.data.dir), "unit"), "utf8").trim()).toBe(
    call?.unit ?? "",
  );
  r.state.active = true;
  for (let i = 0; i < 3; i++) expect(await r.admits("p", "MOX-1", text)).toBe(false);
  expect(r.launches).toHaveLength(1);
  expect(r.events("preflight.started")).toHaveLength(1);
  expect(r.events("preflight.result")).toHaveLength(0);
  r.finish("MOX-1", 1, "");
  expect(await r.admits("p", "MOX-1", text)).toBe(true);
  expect(r.events("preflight.result")).toHaveLength(1);
});

test("a run that dies is recorded once and starts at most three times", async () => {
  const r = rig();
  const text = card("test -f ./nope", "true");
  for (let i = 0; i < 10; i++) expect(await r.admits("p", "MOX-1", text)).toBe(false);
  const results = r.events("preflight.result");
  expect(results).toHaveLength(1);
  expect(results[0]?.data).toMatchObject({ verdict: "died", criterion: 1, project: "p" });
  expect(r.events("preflight.started")).toHaveLength(3);
  expect(r.told).toHaveLength(1);
});

test("the unit gets every defined variable of the pass, by name", async () => {
  const r = rig({ STAGING_TOKEN: "stg-secret-value", API_KEY: "cred-secret-value" });
  Object.assign(r.env, { UNDEFINED_ONE: undefined });
  await r.admits("p", "MOX-1", card("test -f ./nope"));
  const want = Object.fromEntries(Object.entries(r.env).filter((e) => e[1] !== undefined));
  expect(r.launches[0]?.env).toEqual(want);
  expect(r.launches[0]?.env.STAGING_TOKEN).toBe("stg-secret-value");
  expect("UNDEFINED_ONE" in (r.launches[0]?.env ?? {})).toBe(false);
  const shown = JSON.stringify([r.launches[0]?.args, r.events("preflight.started")]);
  expect(shown).not.toContain("stg-secret-value");
  expect(shown).not.toContain("cred-secret-value");
  expect(r.launches[0]?.args).toContain("PATH");
});

const PAIRS: [string, string][] = [
  ["p1", "MOX-1"],
  ["p2", "MOX-2"],
];

const NEEDS = (v: string) =>
  `test -n "$${v}" || { echo "missing environment variable ${v}" >&2; exit 78; }`;

test("access that the kit holds is no owner need; a failed review gets its use line", async () => {
  const r = rig();
  r.writeKit("k", [
    {
      name: "STG_KEY",
      aliases: ["STG_ALIAS"],
      check: "true",
      use: "read it from the staging vault",
      cap: "no spend",
    },
  ]);
  const text = card(NEEDS("STG_ALIAS"));
  seedCard(r.store, text);
  await r.admits("p", "MOX-1", text, "k");
  r.finish("MOX-1", 78, "missing environment variable STG_ALIAS\n");
  expect(await r.admits("p", "MOX-1", text, "k")).toBe(false);
  expect(r.events("owner_need.added")).toHaveLength(0);
  expect(r.told).toHaveLength(0);
  expect(failedReviews(r.store)).toHaveLength(1);
  expect(failedReviews(r.store)[0]?.reply).toContain("read it from the staging vault");
  // The card waits for new text: no new run, no new message.
  expect(await r.admits("p", "MOX-1", text, "k")).toBe(false);
  expect(r.launches).toHaveLength(1);
  expect(r.told).toHaveLength(0);
  expect(failedReviews(r.store)).toHaveLength(1);
});

test("a resource outside the kit is asked for once for every card of the kit", async () => {
  const r = rig();
  r.writeKit("k", []);
  for (const [p, id] of PAIRS) {
    await r.admits(p, id, card(NEEDS("NEW_RES")), "k");
    r.finish(id, 78, "missing environment variable NEW_RES\n");
    await r.admits(p, id, card(NEEDS("NEW_RES")), "k");
  }
  const added = r.events("owner_need.added");
  expect(added).toHaveLength(1);
  expect(added[0]?.data).toMatchObject({ kind: "credential", kit: "k", resource: "NEW_RES" });
  for (const e of r.events("preflight.result"))
    expect(e.data.kit_needs).toEqual([{ id: added[0]?.id ?? 0, resource: "NEW_RES" }]);
});

test("an access failure with no resource name stays one need for each card", async () => {
  const r = rig();
  r.writeKit("k", []);
  for (const [p, id] of PAIRS) {
    await r.admits(p, id, card("curl -f http://x"), "k");
    r.finish(id, 78, "");
    await r.admits(p, id, card("curl -f http://x"), "k");
  }
  const added = r.events("owner_need.added");
  expect(added).toHaveLength(2);
  for (const e of added) expect(e.data.kit).toBeUndefined();
});

test("a granted resource enters the kit and no card of the kit asks again", async () => {
  const r = rig();
  r.writeKit("k", []);
  const ask = async (p: string, id: string) => {
    await r.admits(p, id, card(NEEDS("NEW_RES")), "k");
    r.finish(id, 78, "missing environment variable NEW_RES\n");
    await r.admits(p, id, card(NEEDS("NEW_RES")), "k");
  };
  await ask("p1", "MOX-1");
  await ask("p2", "MOX-2");
  const [need] = r.events("owner_need.added");
  expect(meetOwnerNeed(r.store, need?.id ?? 0, "owner")).toBe(true);
  for (const [p, id] of PAIRS) await r.admits(p, id, card(NEEDS("NEW_RES")), "k");
  const kit = JSON.parse(readFileSync(kitPath(r.env, "k"), "utf8"));
  expect(kit.resources).toEqual([{ name: "NEW_RES", aliases: [], check: "", use: "", cap: "" }]);
  const decisions = readFileSync(join(r.home, ".devd", "decisions.md"), "utf8");
  expect(decisions.match(/preflight-access\[NEW_RES\]/g)).toHaveLength(1);
  // Both cards ran their checks again.
  expect(r.events("preflight.started").filter((e) => e.data.card === "MOX-1")).toHaveLength(2);
  expect(r.events("preflight.started").filter((e) => e.data.card === "MOX-2")).toHaveLength(2);
  // A third card of a third project asks nothing and runs its checks again.
  await ask("p3", "MOX-3");
  expect(r.events("owner_need.added")).toHaveLength(1);
  await r.admits("p3", "MOX-3", card(NEEDS("NEW_RES")), "k");
  expect(r.events("preflight.started").filter((e) => e.data.card === "MOX-3")).toHaveLength(2);
});

test("a granted need with no resource name leaves the kit as it was", async () => {
  const r = rig();
  r.writeKit("k", []);
  const before = readFileSync(kitPath(r.env, "k"), "utf8");
  await r.admits("p1", "MOX-1", card("curl -f http://x"), "k");
  r.finish("MOX-1", 78, "");
  await r.admits("p1", "MOX-1", card("curl -f http://x"), "k");
  const [need] = r.events("owner_need.added");
  expect(meetOwnerNeed(r.store, need?.id ?? 0, "owner")).toBe(true);
  await r.admits("p1", "MOX-1", card("curl -f http://x"), "k");
  expect(readFileSync(kitPath(r.env, "k"), "utf8")).toBe(before);
  expect(existsSync(kitPath(r.env, "k"))).toBe(true);
});

test("a grant of another environment does not stand for a resource of this kit", async () => {
  const r = rig();
  r.writeKit("k", []);
  mkdirSync(join(r.home, ".devd"), { recursive: true });
  writeFileSync(
    join(r.home, ".devd", "decisions.md"),
    "- Owner granted it. (decision preflight-access[NEW_RES], added 2026-12-01)\n",
  );
  await r.admits("p", "MOX-1", card(NEEDS("NEW_RES")), "k");
  r.finish("MOX-1", 78, "missing environment variable NEW_RES\n");
  await r.admits("p", "MOX-1", card(NEEDS("NEW_RES")), "k");
  expect(r.events("owner_need.added")).toHaveLength(1);
});

test("a met need that an Engineer raised for a kit enters the kit with no preflight result", async () => {
  const r = rig();
  r.writeKit("k", []);
  const id = addOwnerNeed(r.store, {
    card: "MOX-9",
    what: "staging key",
    env: null,
    machine: "hq",
    project: "p",
    by: "eng",
    kind: "credential",
    resource: "ENG_RES",
    kit: "k",
    check: "true",
  });
  expect(meetOwnerNeed(r.store, id, "owner")).toBe(true);
  await r.admits("p2", "MOX-2", PROSE, "k");
  const kit = JSON.parse(readFileSync(kitPath(r.env, "k"), "utf8"));
  expect(kit.resources.map((x: { name: string }) => x.name)).toEqual(["ENG_RES"]);
  await r.admits("p2", "MOX-2", PROSE, "k");
  expect(r.events("preflight.kit-granted")).toHaveLength(1);
});
