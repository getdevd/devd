/** The prompt of the release worker: role text, recipe, run; a recipe with a missing section is refused. */
import { describe, expect, test } from "bun:test";

const COMMIT = "d".repeat(40);
const RECIPE = ["prepare", "run", "deployed", "verified", "rollback"]
  .map((s) => `## ${s}\n\nSTEP-${s}\n`)
  .join("\n");

async function prompt(recipe: string) {
  const mod = await import("../../../src/cli/release.ts");
  return mod.releasePrompt(recipe, { project: "p", commit: COMMIT });
}

describe("releasePrompt", () => {
  test("holds the role, the recipe and the run", async () => {
    const got = await prompt(RECIPE);
    const text = "prompt" in Object(got) ? String(Reflect.get(Object(got), "prompt")) : "";
    expect(typeof got).toBe("object");
    expect(text).toContain("Run its steps in order");
    expect(text).toContain("STEP-run");
    expect(text).toContain(COMMIT);
    expect(text.indexOf("Run its steps in order")).toBeLessThan(text.indexOf("STEP-run"));
    expect(text.indexOf("STEP-run")).toBeLessThan(text.indexOf(COMMIT));
  });

  test("refuses a recipe without the verified section, with no prompt", async () => {
    const got = await prompt(RECIPE.replace("## verified", "## other"));
    expect(typeof got).toBe("object");
    expect(got).toEqual({ refusal: "bad recipe", detail: "missing section verified" });
  });
});
