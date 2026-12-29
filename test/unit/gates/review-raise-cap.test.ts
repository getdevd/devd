import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { capOf, raiseCap, raiseCapBy } from "../../../src/gates/review/gate.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(path = join(tempDir(), "d.db")): Store {
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

const caps = (s: Store, n = 2) => Array.from({ length: n }, () => raiseCapBy(s, "A-1").cap);

const raised = (s: Store) =>
  s
    .cardEvents("A-1")
    .filter((e) => e.kind === "review.cap-raised")
    .map((e) => e.data);

describe("raiseCapBy", () => {
  test("adds three rounds each time and logs the new total without a by key", () => {
    const s = open();
    expect(caps(s)).toEqual([12, 15]);
    expect(raised(s)).toEqual([
      { card: "A-1", cap: 12, budget: "fix" },
      { card: "A-1", cap: 15, budget: "fix" },
    ]);
    expect(s.reviewBudget("A-1").cap_raised_at).toBeNull();
    s.close();
  });

  test("two sequential raises on one file at cap 28 end at 30", () => {
    const path = join(tempDir(), "d.db");
    const a = open(path);
    const b = open(path);
    a.raiseReviewCap("A-1");
    for (let i = 0; i < 6; i++) a.addReviewCap("A-1", "fix");
    expect(a.reviewBudget("A-1").cap_extra + 10).toBe(28);
    expect(a.addReviewCap("A-1", "fix")).toEqual({ applied: 2, cap: 30 });
    expect(b.addReviewCap("A-1", "fix")).toEqual({ applied: 0, cap: 30 });
    expect(b.reviewBudget("A-1").cap_extra).toBe(20);
    a.close();
    b.close();
  });

  test("a raise leaves the no-verdict count alone", () => {
    const s = open();
    for (let i = 0; i < 3; i++) s.recordNoVerdictAttempt("A-1");
    raiseCapBy(s, "A-1");
    expect(s.reviewBudget("A-1").no_verdict_attempts).toBe(3);
    s.close();
  });
});

describe("capOf", () => {
  test("a raise on one budget leaves the other budget's cap alone", () => {
    const s = open();
    s.markRebased("A-1");
    raiseCapBy(s, "A-1");
    const b = s.reviewBudget("A-1");
    expect(capOf("rebase", b)).toBe(13);
    expect(capOf("normal", b)).toBe(9);
    s.close();
  });
});

describe("a budget above the limit", () => {
  test("is enforced and reported as 30, and raise-cap refuses", () => {
    const path = join(tempDir(), "d.db");
    const db = new Database(path, { create: true, strict: true });
    for (const m of MIGRATIONS.filter((m) => m.version <= 27)) db.run(m.sql);
    db.run("PRAGMA user_version = 27");
    db.run("INSERT INTO review_budgets (card_id, cap_extra) VALUES ('A-1', 36)");
    db.close();
    const s = open(path);
    expect(capOf("normal", s.reviewBudget("A-1"))).toBe(30);
    expect(raiseCapBy(s, "A-1")).toEqual({ budget: "fix", applied: 0, cap: 30 });
    expect(s.reviewBudget("A-1").cap_extra).toBe(36);
    s.close();
  });
});

describe("the poll raise", () => {
  test("is refused once the fix cap is 30, and the cap stays 30", () => {
    const s = open();
    for (let i = 0; i < 7; i++) raiseCapBy(s, "A-1");
    expect(raiseCap(s, "A-1", "poll")).toBe(false);
    expect(s.reviewBudget("A-1")).toMatchObject({ cap_raised_at: null, cap_extra: 21 });
    expect(raised(s)).toHaveLength(7);
    s.close();
  });

  test("adds one round once", () => {
    const s = open();
    expect(raiseCap(s, "A-1", "poll")).toBe(true);
    expect(raised(s)).toEqual([{ card: "A-1", cap: 10, budget: "fix", by: "poll" }]);
    expect(raiseCap(s, "A-1", "poll")).toBe(false);
    expect(raised(s)).toHaveLength(1);
    s.close();
  });

  test("after a person's raise it gives cap 13 and once more returns false", () => {
    const s = open();
    expect(raiseCapBy(s, "A-1").cap).toBe(12);
    expect(raiseCap(s, "A-1", "poll")).toBe(true);
    expect(raised(s)[1]).toEqual({ card: "A-1", cap: 13, budget: "fix", by: "poll" });
    expect(raiseCap(s, "A-1", "poll")).toBe(false);
    expect(raised(s)).toHaveLength(2);
    s.close();
  });

  test("a person's raise after the poll's gives 13, then 16", () => {
    const s = open();
    expect(raiseCap(s, "A-1", "poll")).toBe(true);
    expect(raiseCapBy(s, "A-1").cap).toBe(13);
    expect(raised(s)[1]).toEqual({ card: "A-1", cap: 13, budget: "fix" });
    expect(raiseCapBy(s, "A-1").cap).toBe(16);
    s.close();
  });
});

describe("the migrations", () => {
  test("version 27 adds cap_extra", () => {
    expect(MIGRATIONS.find((m) => m.version === 27)?.sql).toContain("cap_extra");
  });

  test("version 28 keeps rows with rebase_cap_extra 0", () => {
    const path = join(tempDir(), "d.db");
    const db = new Database(path, { create: true, strict: true });
    expect(MIGRATIONS.find((m) => m.version === 28)?.version).toBe(28);
    expect(MIGRATIONS.find((m) => m.version === 28)?.sql).toContain("rebase_cap_extra");
    for (const m of MIGRATIONS.filter((m) => m.version <= 27)) db.run(m.sql);
    db.run("PRAGMA user_version = 27");
    db.run("INSERT INTO review_budgets (card_id, cap_extra) VALUES ('A-1', 6)");
    db.close();
    const s = open(path);
    expect(s.reviewBudget("A-1")).toMatchObject({ cap_extra: 6, rebase_cap_extra: 0 });
    s.close();
  });
});

describe("the retired refusal code", () => {
  test("appears nowhere in src or roles", async () => {
    const needle = ["cap-already", "raised"].join("-");
    const hits: string[] = [];
    for (const dir of ["src", "roles"]) {
      for await (const f of new Bun.Glob("**/*").scan({
        cwd: join(import.meta.dir, "../../..", dir),
      })) {
        const text = await Bun.file(join(import.meta.dir, "../../..", dir, f)).text();
        if (text.includes(needle)) hits.push(`${dir}/${f}`);
      }
    }
    expect(hits).toEqual([]);
  });
});

describe("the scope-mismatch refusal text", () => {
  test("starts with the refusal and names the card edit, the spec review and the rerun in order", async () => {
    const mod = await import("../../../src/cli/review.ts");
    expect(mod.scopeRefusalText).toBeDefined();
    const text = String(mod.scopeRefusalText?.("MOX-1", ["src/a.ts", "src/b.ts"]));
    expect(text.startsWith("refused scope-mismatch:")).toBe(true);
    const at = [
      "Decided scope line that covers src/a.ts, src/b.ts",
      "devd review spec",
      "devd review raise-cap",
    ].map((s) => text.indexOf(s));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(text).toContain("The review cap was not changed.");
  });
});
