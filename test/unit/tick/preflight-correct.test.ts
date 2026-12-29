/** A pre-start result that needs a new card text stores one failed text review. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { preflightAdmits } from "../../../src/tick/preflight.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const cardText = (...runs: string[]): string =>
  `## Acceptance criteria\n\n${runs
    .map((r, i) => `C${i + 1} | kind: pre-merge | run: \`${r}\` | assert: check ${i + 1}\n`)
    .join("\n")}`;

function rig(text: string) {
  const home = tempDir();
  const repo = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.saveCardText({
    card_id: "MOX-1",
    connection: "c",
    title: "t",
    description: text,
    saved_at: clock.now(),
  });
  store.applySpecVerdict("MOX-1", store.cardState("MOX-1")?.text_rev ?? 0, "PASS");
  const told: string[][] = [];
  const ctx = {
    env: childEnv(home, {}),
    store,
    life: { clock },
    preflightSeams: {
      platform: "linux",
      launch: () => true,
      active: () => false,
      reach: async () => true,
    },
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
  const admits = (kit: string | null = null) =>
    preflightAdmits(ctx, "p", repo, "MOX-1", text, 1, 0, 0, { kit });
  const finish = (code: number, stderr: string) => {
    const started = store
      .eventsOfKind("preflight.started")
      .findLast((e) => e.data.card === "MOX-1");
    const dir = String(started?.data.dir);
    writeFileSync(join(dir, "1-0.code"), `${code}\n`);
    writeFileSync(join(dir, "1-0.err"), stderr);
    writeFileSync(join(dir, "done"), "");
  };
  const kit = (resources: unknown[]) => {
    mkdirSync(join(home, ".devd", "kits"), { recursive: true });
    writeFileSync(
      join(home, ".devd", "kits", "k.json"),
      JSON.stringify({ environment: "k", resources }),
    );
  };
  return { store, told, admits, finish, kit };
}

const failed = (r: ReturnType<typeof rig>) =>
  r.store.specReviewsForCard("MOX-1").filter((x) => x.verdict === "FAIL");

test("a check that already passes stores one failed review, and sends no message", async () => {
  const text = cardText("true");
  const r = rig(text);
  await r.admits();
  r.finish(0, "");
  for (let i = 0; i < 3; i++) expect(await r.admits()).toBe(false);
  const rows = failed(r);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.draft).toBe(text);
  expect(rows[0]?.reply).toContain("[criterion 1]");
  expect(r.store.cardState("MOX-1")?.substate).toBe("spec-failed");
  expect(r.told).toHaveLength(0);
});

test("an access that the test kit offers stores one failed review that names it", async () => {
  const text = cardText(
    'test -n "$STG_ALIAS" || { echo "missing environment variable STG_ALIAS" >&2; exit 78; }',
  );
  const r = rig(text);
  r.kit([
    {
      name: "STG_KEY",
      aliases: ["STG_ALIAS"],
      check: "true",
      use: "read it from the vault",
      cap: "none",
    },
  ]);
  await r.admits("k");
  r.finish(78, "missing environment variable STG_ALIAS\n");
  await r.admits("k");
  await r.admits("k");
  const rows = failed(r);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.reply).toContain("read it from the vault");
  expect(r.told).toHaveLength(0);
});

test("a result stored before the change gets its failed review at the next pass", async () => {
  const text = cardText("true");
  const r = rig(text);
  const hash = (await import("../../../src/tick/preflight.ts")).hashOf(text);
  r.store.appendEvent("preflight.result", {
    card: "MOX-1",
    hash,
    project: "p",
    verdict: "passes",
    criteria: [1],
    gated: true,
  });
  await r.admits();
  await r.admits();
  expect(failed(r)).toHaveLength(1);
});

test("access that waits for the owner stores no failed review", async () => {
  const text = cardText(
    'test -n "$OWNER_KEY" || { echo "missing environment variable OWNER_KEY" >&2; exit 78; }',
  );
  const r = rig(text);
  await r.admits();
  r.finish(78, "missing environment variable OWNER_KEY\n");
  await r.admits();
  expect(failed(r)).toHaveLength(0);
});

test("a check that fails as it should stores no failed review", async () => {
  const r = rig(cardText("test -f nope"));
  await r.admits();
  r.finish(1, "");
  expect(await r.admits()).toBe(true);
  expect(failed(r)).toHaveLength(0);
});

test("a kit hold stored before the change names its criterion and its access", async () => {
  const text = cardText(
    'test -n "$STG_ALIAS" || { echo "missing environment variable STG_ALIAS" >&2; exit 78; }',
  );
  const r = rig(text);
  r.kit([
    {
      name: "STG_KEY",
      aliases: ["STG_ALIAS"],
      check: "true",
      use: "read it from the vault",
      cap: "none",
    },
  ]);
  await r.admits("k");
  r.finish(78, "missing environment variable STG_ALIAS\n");
  const hash = (await import("../../../src/tick/preflight.ts")).hashOf(text);
  r.store.appendEvent("preflight.result", {
    card: "MOX-1",
    hash,
    project: "p",
    verdict: "access",
    need: null,
    keys: [],
    hold: true,
  });
  await r.admits("k");
  const rows = failed(r);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.reply).toContain("criterion 1");
  expect(rows[0]?.reply).toContain("read it from the vault");
});

test("a legacy kit hold does not call a resource reachable that it still waits for", async () => {
  const text = cardText(
    'test -n "$STG_ALIAS" || { echo "missing environment variable STG_ALIAS" >&2; exit 78; }',
  );
  const r = rig(text);
  r.kit([
    {
      name: "STG_KEY",
      aliases: ["STG_ALIAS"],
      check: "true",
      use: "read it from the vault",
      cap: "none",
    },
  ]);
  await r.admits("k");
  r.finish(78, "missing environment variable STG_ALIAS\n");
  const hash = (await import("../../../src/tick/preflight.ts")).hashOf(text);
  r.store.appendEvent("preflight.result", {
    card: "MOX-1",
    hash,
    project: "p",
    verdict: "access",
    need: null,
    keys: [],
    kit: "k",
    kit_needs: [{ id: 99, resource: "STG_KEY" }],
    hold: true,
  });
  await r.admits("k");
  expect(failed(r)).toHaveLength(1);
  expect(String(failed(r)[0]?.reply)).not.toContain("read it from the vault");
});
