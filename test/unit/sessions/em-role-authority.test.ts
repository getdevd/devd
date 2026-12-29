/** The EM role text grants verify, rehome, bundle and push, and keeps the gates and owner asks. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const text = readFileSync(join(REPO_ROOT, "roles", "em.md"), "utf8");
const lines = text.split("\n");

/** The lines of the `## <title>` section. */
function section(title: string): string[] {
  const start = lines.indexOf(`## ${title}`);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return end < 0 ? rest : rest.slice(0, end);
}

const RUNS = [
  "`devd verify`",
  "`devd verify --reset",
  "`devd session rehome`",
  "`git bundle`",
  "push of an Engineer branch",
];

/** Whether a line forbids the EM to run verify, rehome, bundle or a push. */
function forbids(line: string): boolean {
  const five = "(verify|rehome|bundle|push|git)";
  const words = new RegExp(
    `(must not|may not|prohibited from|forbidden to|\\bnever\\b|\\bnot\\b)[^.]*\\b(run|runs|running)\\b[^.]*${five}`,
    "i",
  );
  return words.test(line);
}

describe("roles/em.md authority", () => {
  test("What the EM may run has one You may run bullet for each of the five", () => {
    const bullets = section("What the EM may run").filter((l) => l.startsWith("- "));
    for (const r of RUNS) {
      const hits = bullets.filter((l) => l.startsWith("- You may run") && l.includes(r));
      expect(hits).toHaveLength(1);
    }
  });

  test("no line forbids the EM any of the five", () => {
    expect(lines.filter(forbids)).toEqual([]);
  });

  test("the prohibition check catches unquoted and quoted prohibitions", () => {
    for (const bad of [
      "- The EM must not run verify on a card.",
      "- You may not run devd session rehome.",
      "- The EM is prohibited from running a push of an Engineer branch.",
      "- The EM is forbidden to run git bundle.",
      "- You never run `devd verify --reset <card>`.",
      "- The EM does not run rehome.",
      "- The EM never runs git.",
      "- The EM never runs `git` in a repo.",
      "- The EM does not run git.",
      "- The EM does not run `git`.",
      "- You do not run `devd verify` or a push.",
    ])
      expect(forbids(bad)).toBe(true);
    expect(forbids("- You may run `git bundle` to carry a branch.")).toBe(false);
  });

  test("the old forbidding lines are gone", () => {
    for (const l of lines) {
      expect(forbids(l)).toBe(false);
      expect(l).not.toMatch(/never runs? `?git/i);
      expect(l).not.toMatch(/run `git`, run `devd ship`, `devd done` or `devd verify`/);
      expect(l).not.toMatch(/(do|does) not run (`git`|`devd verify`|a push)/i);
    }
  });

  test("the EM never overrides, skips or waives a gate or review by devd verify", () => {
    expect(lines).toContain(
      "- Never override, skip or waive a gate or a review by `devd verify`; ask the TL to fix the code and run a new gate. Why: a pass holds for the tree it saw.",
    );
  });

  test("the wake rule finds the top risk and the send-nothing line is gone", () => {
    expect(text).toContain("each wake find the top risk and act on it");
    expect(text).not.toContain("send nothing");
    expect(text).not.toContain("do nothing and send");
  });

  test("a TL ask is answered with a decision", () => {
    expect(text).toContain('run `devd answer <msg-id> "<your decision>"`');
    expect(text).not.toContain("smallest safe step");
    expect(text).not.toContain("not settled by the card or decisions.md");
  });

  test("Owner approval needed lists the owner topics in one rule", () => {
    const items = section("Owner approval needed").filter((l) => l.startsWith("- "));
    expect(items).toHaveLength(1);
    for (const k of [
      "spending money",
      "creating, copying or changing credentials or broadening access",
      "use existing scoped credentials for approved work as Environment recovery says",
      "deleting data",
      "a release with no standing yes",
      "changing a goal or a decision",
    ])
      expect(items[0]).toContain(k);
  });
});
