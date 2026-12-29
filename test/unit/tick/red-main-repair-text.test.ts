import { describe, expect, test } from "bun:test";

// The module loads inside the test, so a base without it fails by assertion and not by a load error.
const load = () => import("../../../src/tick/red-main-repair.ts").catch(() => null);

describe("the text of a repair card", () => {
  test("names every red check, the red commit and one unit criterion that runs them", async () => {
    const mod = await load();
    expect(mod?.repairText).toBeDefined();
    const card = mod?.repairText({
      name: "app",
      test: ["bun", "test"],
      checks: ["test/a.test.ts", "test/b.test.ts"],
      commit: "f".repeat(40),
      likely: [],
      output: "1 fail",
    });
    expect(card?.title).toContain("Repair main of app");
    const text = card?.description ?? "";
    expect(text).toContain("Repo: app");
    expect(text).toContain("test/a.test.ts");
    expect(text).toContain("test/b.test.ts");
    expect(text).toContain(`Red commit: ${"f".repeat(40)}`);
    expect(text).toMatch(
      /^C1 \| kind: unit \| repo: app \| run: `bun test test\/a\.test\.ts test\/b\.test\.ts`/m,
    );
    expect(text).not.toMatch(/^C2 \|/m);
    expect(text).not.toContain("## Files");
  });
});
