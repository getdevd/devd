import { describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createCalls, setup } from "../../helpers/followup-file.ts";

const NEEDS_TYPE = "a follow-up card needs a type: give --type bug or --type feature";
const NEEDS_PRIORITY =
  "a follow-up card needs a priority: give --priority urgent, high, medium or low";

describe("devd followup file needs a type and a priority", () => {
  test("a missing type exits 2 and leaves the follow-up open", async () => {
    const t = setup();
    t.seed("x");
    const res = await t.fileRaw("1", "--priority", "high");
    expect(res.code).toBe(2);
    expect(res.err).toContain(NEEDS_TYPE);
    expect(t.rows()[0]).toMatchObject({ status: "open" });
    expect(createCalls(t.one)).toBe(0);
  });

  test("a missing priority exits 2 and leaves the follow-up open", async () => {
    const t = setup();
    t.seed("x");
    const res = await t.fileRaw("1", "--type", "feature");
    expect(res.code).toBe(2);
    expect(res.err).toContain(NEEDS_PRIORITY);
    expect(t.rows()[0]).toMatchObject({ status: "open" });
    expect(createCalls(t.one)).toBe(0);
  });

  test("the card is created with the kind and the priority", async () => {
    const t = setup();
    t.seed("x");
    const res = await t.fileRaw("1", "--type", "bug", "--priority", "medium");
    expect(res.code).toBe(0);
    expect(t.one.calls.filter((c) => c.op === "createCard")).toMatchObject([
      { kind: "bug", priority: "medium" },
    ]);
    expect(t.rows()[0]).toMatchObject({ status: "filed" });
  });

  test("a failed create releases the claim", async () => {
    const t = setup();
    t.seed("x");
    t.one.failOps.add("createCard");
    const res = await t.fileRaw("1", "--type", "bug", "--priority", "medium");
    expect(res.code).toBe(1);
    expect(t.rows()[0]).toMatchObject({ status: "open" });
  });

  test("--again needs both flags and leaves a filing row unchanged", async () => {
    const t = setup();
    t.seed("x", "filing");
    const before = t.rows();
    const a = await t.fileRaw("1", "--again", "--priority", "high");
    expect(a.code).toBe(2);
    expect(a.err).toContain(NEEDS_TYPE);
    const b = await t.fileRaw("1", "--again", "--type", "bug");
    expect(b.code).toBe(2);
    expect(b.err).toContain(NEEDS_PRIORITY);
    expect(t.rows()).toEqual(before);
    expect(t.rows()[0]).toMatchObject({ status: "filing" });
  });

  test("a value outside the enums exits 2 and makes no call", async () => {
    const t = setup();
    t.seed("x");
    const pairs: string[][] = [
      ["chore", "high"],
      ["bug", "none"],
      ["bug", "highest"],
    ];
    for (const [type = "", priority = ""] of pairs) {
      const res = await t.fileRaw("1", "--type", type, "--priority", priority);
      expect(res.code).toBe(2);
    }
    expect(t.one.calls).toEqual([]);
    expect(t.rows()[0]).toMatchObject({ status: "open" });
  });

  test("the refusal comes before the config and the store are opened", async () => {
    const t = setup();
    rmSync(join(t.home, ".devd", "config.json"));
    const run = (...args: string[]) => t.fileRaw("1", ...args);
    const a = await run("--priority", "high");
    expect(a.code).toBe(2);
    expect(a.err).toContain(NEEDS_TYPE);
    const b = await run("--type", "bug");
    expect(b.code).toBe(2);
    expect(b.err).toContain(NEEDS_PRIORITY);
    const c = await run("--again", "--type", "bug");
    expect(c.code).toBe(2);
    expect(c.err).toContain(NEEDS_PRIORITY);
    expect(existsSync(join(t.home, ".devd", "devd.db"))).toBe(false);
  });

  test("a stale filing row is filed again with the flags", async () => {
    const t = setup();
    t.seed("x", "filing");
    t.clock.advance(600_001);
    const res = await t.fileRaw("1", "--again", "--type", "feature", "--priority", "low");
    expect(res.code).toBe(0);
    expect(t.one.calls.filter((c) => c.op === "createCard")).toMatchObject([
      { kind: "feature", priority: "low" },
    ]);
  });

  test("the stale-claim hint names both flags and works with real values", async () => {
    const t = setup();
    t.seed("x", "filing");
    t.clock.advance(600_001);
    const res = await t.fileRaw("1", "--type", "bug", "--priority", "low");
    expect(res.code).toBe(1);
    expect(res.err).toContain(
      "devd followup file 1 --again --type <bug|feature> --priority <urgent|high|medium|low>",
    );
    expect(res.err).toContain("a duplicate is possible");
    const again = await t.fileRaw("1", "--again", "--type", "bug", "--priority", "low");
    expect(again.code).toBe(0);
  });

  test("the usage text names both flags", async () => {
    const t = setup();
    const res = await t.cli(["followup"]);
    expect(res.err + res.out).toContain(
      "file <id> --type <bug|feature> --priority <urgent|high|medium|low> [--again]",
    );
  });
});
