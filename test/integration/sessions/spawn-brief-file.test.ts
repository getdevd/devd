import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { engineerRepo } from "../../helpers/engineer-repo.ts";

setDefaultTimeout(90_000);

const CRIT = "\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: x";
const prefix = (title: string) => `Card A-1: ${title}\n\n`;

describe("a long card text", () => {
  test("exactly 8000 characters stays in the message", async () => {
    const t = await engineerRepo();
    const description = `${"d".repeat(8000 - prefix("T").length - CRIT.length)}${CRIT}`;
    t.tracker.put("A-1", "Todo", "T", description);
    t.approveSpec("A-1");
    await t.spawn("A-1");
    const message = t.runner.specs[0]?.firstMessage ?? "";
    expect(`${prefix("T")}${description}`.length).toBe(8000);
    expect(message).toBe(`Start work on card A-1.\n\n${prefix("T")}${description}`);
    expect(existsSync(join(t.repo.home, ".devd", "briefs"))).toBe(false);
  });

  const cases: [string, string, string][] = [
    ["8001 characters", "QQQ", `${"d".repeat(8001 - prefix("QQQ").length - CRIT.length)}${CRIT}`],
    [
      "30000 characters",
      "QQQ",
      `${"line-of-text\n".repeat(2500).slice(0, 30000 - prefix("QQQ").length - CRIT.length - 1)}x${CRIT}`,
    ],
    ["a 20000-character title", "t".repeat(20000), `short${CRIT}`],
  ];
  for (const [name, title, description] of cases) {
    test(`${name} goes to a file`, async () => {
      const t = await engineerRepo();
      t.tracker.put("A-1", "Todo", title, description);
      t.approveSpec("A-1");
      await t.spawn("A-1");
      const message = t.runner.specs[0]?.firstMessage ?? "";
      const file = join(t.repo.home, ".devd", "briefs", "A-1.md");
      expect(prefix(title).length + description.trim().length).toBeGreaterThan(8000);
      if (name === "30000 characters") {
        expect(prefix(title).length + description.length).toBe(30000);
      }
      expect(message.length).toBeLessThan(600);
      expect(message.startsWith("Start work on card A-1.\n")).toBe(true);
      expect(message).toContain(file);
      expect(message).not.toContain(title.slice(0, 50));
      expect(message).not.toContain(description.slice(0, 50));
      expect(readFileSync(file, "utf8")).toBe(`${prefix(title)}${description.trim()}`);
      expect(readdirSync(join(t.repo.home, ".devd", "briefs"))).toEqual(["A-1.md"]);
      expect(t.db((s) => s.latestCardText("A-1"))?.description).toBe(description);
    });
  }

  test("a second spawn overwrites the file", async () => {
    const t = await engineerRepo();
    t.tracker.put("A-1", "Todo", "T", `${"a".repeat(9000)}${CRIT}`);
    t.approveSpec("A-1");
    await t.spawn("A-1");
    for (const row of t.db((s) => s.runningSessions())) {
      t.db((s) => s.recordSessionExit(row.session_id, null));
    }
    t.tracker.put("A-1", "Todo", "T", `${"b".repeat(9000)}${CRIT}`);
    t.approveSpec("A-1");
    await t.spawn("A-1");
    const file = join(t.repo.home, ".devd", "briefs", "A-1.md");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(`${prefix("T")}${"b".repeat(9000)}${CRIT}`);
    expect(readdirSync(join(t.repo.home, ".devd", "briefs"))).toEqual(["A-1.md"]);
  });

  test("an unwritable briefs path does not stop the spawn", async () => {
    const t = await engineerRepo();
    t.tracker.put("A-1", "Todo", "T", `${"d".repeat(9000)}${CRIT}`);
    mkdirSync(join(t.repo.home, ".devd"), { recursive: true });
    writeFileSync(join(t.repo.home, ".devd", "briefs"), "not a directory");
    t.approveSpec("A-1");
    const spawned = await t.spawn("A-1");
    expect(spawned.code).toBe(0);
    expect(t.runner.specs[0]?.firstMessage).toContain("could not be written to a file");
    const log = readFileSync(join(t.repo.home, ".devd", "devd.log"), "utf8");
    expect(log).toContain("A-1");
    expect(log).toContain("warn");
  });

  test("a failed rename leaves no temporary file", async () => {
    const t = await engineerRepo();
    t.tracker.put("A-1", "Todo", "T", `${"d".repeat(9000)}${CRIT}`);
    mkdirSync(join(t.repo.home, ".devd", "briefs", "A-1.md"), { recursive: true });
    t.approveSpec("A-1");
    const spawned = await t.spawn("A-1");
    expect(spawned.code).toBe(0);
    expect(t.runner.specs[0]?.firstMessage).toContain("could not be written to a file");
    expect(readdirSync(join(t.repo.home, ".devd", "briefs"))).toEqual(["A-1.md"]);
  });
});
