import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setup } from "../../helpers/followup-file.ts";

describe("a card always has a project", () => {
  test("card create without --project is refused and names the flag", async () => {
    const t = setup();
    const res = await t.cli(["card", "create", "T", "--body-file", "/nonexistent/b.md"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("a card needs a project: give --project <name>");
    expect(t.one.calls).toEqual([]);
  });

  test("a follow-up is created in the project and milestone of its source card", async () => {
    const t = setup();
    t.one.put("A-1", "Todo", "src", "", { project: "ProjP", milestone: "M2" });
    t.seed("Do the thing");
    const res = await t.file("1");
    expect(res.code).toBe(0);
    expect(t.one.calls.filter((c) => c.op === "createCard")).toEqual([
      {
        op: "createCard",
        title: "Do the thing",
        description: "Do the thing\n\nSource: https://example.test/A-1",
        project: "ProjP",
        milestone: "M2",
        kind: "bug",
        priority: "medium",
      },
    ]);
  });

  test("a source card with no project makes no card", async () => {
    const t = setup();
    t.one.put("A-1", "Todo", "src", "", { project: null });
    const id = t.seed("x");
    const res = await t.file(String(id));
    expect(res.code).toBe(1);
    expect(res.err).toContain("has no project");
    expect(t.one.calls.some((c) => c.op === "createCard")).toBe(false);
    expect(t.rows()[0]).toMatchObject({ status: "open", claim_token: null });
  });

  test("set-milestone on a card with no project sets both in one call", async () => {
    const t = setup();
    t.one.milestoneNames = ["M2"];
    t.one.put("A-2", "Todo", "x", "", { project: null });
    const res = await t.cli(["card", "set-milestone", "A-2", "M2", "--project", "p1"]);
    expect(res.code).toBe(0);
    expect(t.one.calls.filter((c) => c.op === "setMilestone")).toEqual([
      { op: "setMilestone", id: "A-2", name: "M2", fallbackProject: "p1" },
    ]);
    expect(t.one.cards.get("A-2")).toMatchObject({ project: "p1", milestone: "M2" });
  });

  test("set-milestone on a card with a project leaves the project alone", async () => {
    const t = setup();
    t.one.milestoneNames = ["M2"];
    t.one.put("A-2", "Todo", "x", "", { project: "Keep" });
    await t.cli(["card", "set-milestone", "A-2", "M2", "--project", "p1"]);
    expect(t.one.cards.get("A-2")).toMatchObject({ project: "Keep", milestone: "M2" });
  });

  test("card create uses the tracker_project of the configured project", async () => {
    const t = setup();
    // A base without the helper's `home` fails here by assertion, not by a type error.
    const home = "home" in t ? t.home : undefined;
    expect(home).toBeDefined();
    if (home === undefined) return;
    const file = join(home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    config.projects.p1.tracker_project = "Apollo";
    writeFileSync(file, JSON.stringify(config));
    const body = join(home, "b.md");
    writeFileSync(body, "body");
    const res = await t.cli([
      "card",
      "create",
      "T",
      "--body-file",
      body,
      "--project",
      "p1",
      "--type",
      "bug",
      "--priority",
      "high",
    ]);
    expect(res.code).toBe(0);
    expect(t.one.calls.filter((c) => c.op === "createCard")).toMatchObject([
      { op: "createCard", project: "Apollo" },
    ]);
  });
});
