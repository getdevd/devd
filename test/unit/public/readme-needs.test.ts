import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sandboxItems } from "../../../src/sessions/claude/sandbox.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

const text = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");
const section = (title: string) =>
  text.split(/^## /m).find((p) => p.startsWith(`${title}\n`)) ?? "";
const bullets = flat(section("What you need")).split(/ (?=- )/);
const linuxOnly = bullets.find((b) => b.startsWith("- On Linux only")) ?? "";
const shared = bullets.find((b) => b.startsWith("- On macOS and Linux")) ?? "";
const programs = (os: "linux" | "darwin") => sandboxItems(os).filter((i) => !i.includes(" "));
const named = (s: string, w: string) => s.includes(`\`${w}\``);

describe("README 'What you need' matches sandboxItems", () => {
  test("the Linux only line exists", () => expect(linuxOnly).not.toBe(""));
  test("the shared line names macOS and Linux", () => {
    expect(shared).toContain("macOS");
    expect(shared).toContain("Linux");
  });
  for (const p of programs("darwin"))
    test(`darwin program ${p} is outside the Linux only line`, () => {
      expect(named(linuxOnly, p)).toBe(false);
      expect(named(shared, p)).toBe(true);
    });
  for (const p of programs("linux").filter((x) => !programs("darwin").includes(x)))
    test(`linux program ${p} is in the Linux only line`, () =>
      expect(named(linuxOnly, p)).toBe(true));
});

describe("README 'Your first task' states the repositories that work", () => {
  const card = section("Your first task");
  const before = flat(card.slice(0, card.indexOf("```")));
  test("a bun repository", () => expect(before).toMatch(/accepts a bun repository,/));
  test("npm or pnpm with vitest", () =>
    expect(before).toMatch(/an npm or pnpm repository that uses vitest,/));
  test("uv with pytest", () => expect(before).toMatch(/and a uv repository that uses pytest\./));
  test("the lockfile is required", () =>
    expect(before).toMatch(/The repository needs its lockfile:/));
});
