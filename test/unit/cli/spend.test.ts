import { expect, test } from "bun:test";
import { HOUR, SPEND_NOW, spendRig } from "../../helpers/spend-rig.ts";

/** The spend view, loaded inside the tests: a base without it fails by assertion, not by a load error. */
async function load() {
  const read = await import("../../../src/metrics/spend-read.ts").catch(() => null);
  const view = await import("../../../src/metrics/spend.ts").catch(() => null);
  expect(read?.readSpend).toBeDefined();
  expect(view?.spendLines).toBeDefined();
  if (read === null || view === null) throw new Error("the spend modules are missing");
  return { readSpend: read.readSpend, spendLines: view.spendLines };
}

test("spend lists card and role lines highest first with model, hours since progress and the total", async () => {
  const { readSpend, spendLines } = await load();
  const r = spendRig();
  const eng1 = r.session("eng:C-1", "engineer", "C-1");
  const eng2 = r.session("eng:C-2", "engineer", "C-2");
  const em = r.session("em", "em", null);
  const tl = r.session("tl:p", "tl", null);
  r.turnOf(eng1, "m-hi", 1); // 10 USD
  r.turnOf(eng1, "m-lo", 1); // 2 USD: the model that cost most stays m-hi
  r.turnOf(eng2, "m-lo", 3); // 6 USD
  r.turnOf(em, "m-hi", 0.25); // 2.5 USD
  r.turnOf(tl, "m-lo", 0.5); // 1 USD
  r.turnOf(tl, "unpriced-model", 1); // no price row: no money, counted as tokens
  const out = readSpend(r.store, {}, { HOME: r.home }, SPEND_NOW, 0);
  const lines = spendLines(out.report);
  expect(lines).toEqual([
    "C-1  engineer  m-hi  $12.00  10.0 h since progress",
    "C-2  engineer  m-lo  $6.00  10.0 h since progress",
    "-  em  m-hi  $2.50  0.0 h since progress",
    "-  tl  unpriced-model  $1.00  0.0 h since progress  unpriced 1000000 tokens",
    "total  $21.50",
  ]);
  expect(out.report.total_usd).toBe(12 + 6 + 2.5 + 1);
});

test("a turn before --since is left out, and a card's progress event sets its hours", async () => {
  const { readSpend } = await load();
  const r = spendRig();
  const eng = r.session("eng:C-1", "engineer", "C-1");
  r.turnOf(eng, "m-hi", 1, 90);
  r.turnOf(eng, "m-hi", 2, 10);
  r.clock.advance(0);
  const { report } = readSpend(r.store, {}, { HOME: r.home }, SPEND_NOW, SPEND_NOW - HOUR);
  expect(report.total_usd).toBe(20);
  expect(report.lines[0]?.hours_since_progress).toBe(10);
});
