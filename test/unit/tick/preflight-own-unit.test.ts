/** A project that sets nothing runs its check as a unit and ends a check that keeps dying. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { preflightAdmits } from "../../../src/tick/preflight.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("a dying check starts three times as a unit, then is recorded as died once", async () => {
  const r = preflightRig();
  const text = cardText("false");
  expect(await r.admits("MOX-7", text)).toBe(false);
  expect(r.units).toHaveLength(1);
  expect(r.units[0]).toContain("MOX-7");
  expect(r.events("preflight.started")[0]?.data.unit).toBe(r.units[0] ?? "");
  for (let i = 0; i < 6; i++) expect(await r.admits("MOX-7", text)).toBe(false);
  expect(r.units).toHaveLength(3);
  const results = r.events("preflight.result");
  expect(results).toHaveLength(1);
  expect(results[0]?.data).toMatchObject({ verdict: "died", card: "MOX-7" });
  expect(r.told).toHaveLength(1);
  expect(r.told[0]?.join(" ")).toContain("MOX-7");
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
    events: (kind: string) => store.value.eventsOfKind(kind),
    admits: (id: string, text: string) =>
      preflightAdmits(ctx, "p", repo, id, text, 1, 0, 0, { kit: null }),
  };
}
