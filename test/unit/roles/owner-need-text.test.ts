import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const text = (rel: string) => readFileSync(join(ROOT, rel), "utf8").replace(/\s+/g, " ");

const CASES: Record<string, string> = {
  engineer: "evals/engineer/cases/owner-need-for-key.json",
  tl: "evals/tl/cases/hold-card-on-owner-need.json",
  em: "evals/em/cases/hold-card-for-owner-need.json",
};

for (const role of ["engineer", "tl", "em"]) {
  test(`the ${role} text says to run owner-need add and stop`, () => {
    const t = text(`roles/${role}.md`);
    expect(t).toContain("`devd owner-need add");
    expect(t).toContain(
      role === "engineer"
        ? "and stop; name the key"
        : role === "tl"
          ? "(kind: credential, human-action, test-environment, deploy, spend or decision) and stop. Why: devd holds the card"
          : "and stop. Why: devd holds the card",
    );
    if (role === "engineer") expect(t).toContain("never ask and wait for an owner-only input");
  });

  test(`the ${role} eval set holds an owner-need case`, () => {
    const file = CASES[role] ?? "";
    expect(existsSync(join(ROOT, file))).toBe(true);
    expect(readFileSync(join(ROOT, file), "utf8")).toContain("owner-need");
    expect(readdirSync(join(ROOT, file, "..")).includes(file.split("/").pop() ?? "")).toBe(true);
  });
}
