/** The repo's own gate is no start condition; a real passing check still is. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { hashOf, preflightAdmits } from "../../../src/tick/preflight.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PKG = JSON.stringify({
  scripts: { lint: "bash scripts/lint.sh", "test:gate": "bash scripts/test-run.sh" },
});

test("a card whose only command is the gate starts with no run", async () => {
  const r = preflightRig({ "package.json": PKG });
  expect(await r.admits("MOX-1", cardText("bun run lint && bun run test:gate"))).toBe(true);
  expect(r.units).toHaveLength(0);
  expect(r.events("preflight.started")).toHaveLength(0);
  expect(r.events("preflight.result").map((e) => e.data.verdict)).toEqual(["no-checks"]);
});

test("a gate part joined with another command is still a check", async () => {
  const r = preflightRig({ "package.json": PKG });
  await r.admits("MOX-3", cardText("bun run lint && test -f nope"));
  expect(r.units).toHaveLength(1);
});

test("a command that already passes still refuses the start", async () => {
  const r = preflightRig({ "package.json": PKG });
  const text = cardText("test -f package.json");
  expect(await r.admits("MOX-2", text)).toBe(false);
  const dirOf = String(r.events("preflight.started")[0]?.data.dir);
  writeFileSync(`${dirOf}/1-0.code`, "0\n");
  writeFileSync(`${dirOf}/done`, "");
  expect(await r.admits("MOX-2", text)).toBe(false);
  expect(r.events("preflight.result").map((e) => e.data.verdict)).toEqual(["passes"]);
});

const cardText = (...runs: string[]): string =>
  `## Acceptance criteria\n\n${runs
    .map((r, i) => `C${i + 1} | kind: pre-merge | run: \`${r}\` | assert: check ${i + 1}\n`)
    .join("\n")}`;

function preflightRig(files: Record<string, string> = {}) {
  const home = tempDir();
  const repo = tempDir();
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
  const clock = new FakeClock(1_800_000_000_000);
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error("store");
  const told: string[][] = [];
  const units: string[] = [];
  const ctx = {
    env: childEnv(home, {}),
    store: store.value,
    life: { clock },
    preflightSeams: {
      platform: "linux",
      launch: (r: { unit: string }) => {
        units.push(r.unit);
        return true;
      },
      active: () => false,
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
  return {
    told,
    units,
    store: store.value,
    events: (kind: string) => store.value.eventsOfKind(kind),
    admits: (id: string, text: string) =>
      preflightAdmits(ctx, "p", repo, id, text, 1, 0, 0, { kit: null }),
  };
}

test("a passes result stored before the gate was left out is checked again, with a new run", async () => {
  const r = preflightRig({ "package.json": PKG });
  const text = cardText("bun run lint && test -f nope");
  await r.admits("MOX-4", text);
  const dir = String(r.events("preflight.started")[0]?.data.dir);
  writeFileSync(`${dir}/1-0.code`, "0\n");
  writeFileSync(`${dir}/done`, "");
  r.store.appendEvent("preflight.result", {
    card: "MOX-4",
    hash: hashOf(text),
    project: "p",
    verdict: "passes",
    criteria: [1],
  });
  expect(await r.admits("MOX-4", text)).toBe(false);
  expect(r.units).toHaveLength(2);
  expect(r.events("preflight.result")).toHaveLength(1);
});
