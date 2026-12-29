/** The lint and test commands of the repo's own config are no start condition. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { preflightAdmits } from "../../../src/tick/preflight.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CONFIG = JSON.stringify({
  lint: ["bun", "run", "lint"],
  test: ["bun", "test"],
  test_report: "report.xml",
});
const pkg = (check: string) => JSON.stringify({ scripts: { check, lint: "biome check ." } });

const cardText = (run: string): string =>
  `## Acceptance criteria\n\nC1 | kind: pre-merge | run: \`${run}\` | assert: it holds\n`;

/** Whether a card with this one run line starts at once, and how many units the pass launched. */
async function start(
  run: string,
  files: Record<string, string>,
): Promise<{ admitted: boolean; units: number; verdicts: unknown[]; errors: number }> {
  const home = tempDir();
  const repo = tempDir();
  mkdirSync(join(repo, ".devd"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
  const clock = new FakeClock(1_800_000_000_000);
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error("store");
  let units = 0;
  const ctx = {
    env: childEnv(home, {}),
    store: store.value,
    life: { clock },
    preflightSeams: {
      platform: "linux",
      launch: () => {
        units += 1;
        return true;
      },
      active: () => false,
    },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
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
  const text = cardText(run);
  const ask = () => preflightAdmits(ctx, "p", repo, "R-1", text, 1, 0, 0, { kit: null });
  let admitted = await ask();
  // A check that was launched ends with exit 0: the pass must record a finished `passes` verdict.
  const started = store.value.eventsOfKind("preflight.started")[0];
  if (started !== undefined) {
    const dir = String(started.data.dir);
    writeFileSync(join(dir, "1-0.code"), "0\n");
    writeFileSync(join(dir, "done"), "");
    admitted = await ask();
  }
  return {
    admitted,
    units,
    verdicts: store.value.eventsOfKind("preflight.result").map((e) => e.data.verdict),
    errors: ctx.tally.errors + store.value.eventsOfKind("tick.error").length,
  };
}

const withConfig = { ".devd/config.json": CONFIG };

test("the test command of the repo config is left out", async () => {
  const r = await start("bun test", withConfig);
  expect(r).toEqual({ admitted: true, units: 0, verdicts: ["no-checks"], errors: 0 });
});

test("the lint command of the repo config is left out", async () => {
  expect((await start("bun run lint", withConfig)).admitted).toBe(true);
});

test("a package script that maps to the test command is left out", async () => {
  const files = { ...withConfig, "package.json": pkg("bun test") };
  for (const run of ["bun run check", "npm run check"])
    expect(await start(run, files)).toMatchObject({ admitted: true, units: 0 });
});

test("a package script that maps to another command is a check", async () => {
  const files = { ...withConfig, "package.json": pkg("bun test --watch") };
  expect(await start("bun run check", files)).toMatchObject({
    admitted: false,
    units: 1,
    verdicts: ["passes"],
    errors: 0,
  });
});

test("the test command twice in one line is a check", async () => {
  expect(await start("bun test && bun test", withConfig)).toMatchObject({
    admitted: false,
    units: 1,
    verdicts: ["passes"],
  });
});

test("a command with one more word is a check", async () => {
  const r = await start("bun test test/add.test.ts", withConfig);
  expect(r).toMatchObject({
    admitted: false,
    units: 1,
    verdicts: ["passes"],
    errors: 0,
  });
});

test("another test command in the config leaves `bun test` a check", async () => {
  const files = {
    ".devd/config.json": JSON.stringify({
      lint: ["true"],
      test: ["npm", "test"],
      test_report: "report.xml",
    }),
  };
  expect(await start("bun test", files)).toMatchObject({
    admitted: false,
    units: 1,
    verdicts: ["passes"],
    errors: 0,
  });
});

test("no repo config, or one that is not valid, leaves `bun test` a check", async () => {
  expect(await start("bun test", {})).toMatchObject({
    admitted: false,
    units: 1,
    verdicts: ["passes"],
    errors: 0,
  });
  const bad = { ".devd/config.json": "{ not json" };
  expect(await start("bun test", bad)).toMatchObject({
    admitted: false,
    units: 1,
    verdicts: ["passes"],
    errors: 0,
  });
  const wrong = { ".devd/config.json": JSON.stringify({ lint: "bun run lint" }) };
  expect(await start("bun test", wrong)).toMatchObject({
    admitted: false,
    units: 1,
    verdicts: ["passes"],
    errors: 0,
  });
});
