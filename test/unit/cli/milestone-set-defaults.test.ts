import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setup } from "../../helpers/followup-file.ts";

const EM = { DEVD_ROLE: "em", DEVD_SESSION_ID: "s1", DEVD_SESSION_SECRET: "x" };

function rig(current?: string) {
  const t = setup();
  if (current !== undefined) {
    const path = join(t.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.projects.p1.current_milestone = current;
    writeFileSync(path, JSON.stringify(config));
  }
  t.one.projectList = [{ id: "pid", name: "p1", url: "u" }];
  t.one.projectMilestones.set("pid", [
    { id: "m1", name: "M6.4 Work set", sortOrder: 0 },
    { id: "m2", name: "M9", sortOrder: 1 },
  ]);
  t.one.put("A-1", "Todo", "source", "", {
    milestone: "M9",
    milestoneOrder: 1,
    project: "p1",
    projectId: "pid",
  });
  t.one.put("A-2", "Backlog", "outside", "", {
    milestone: "M9",
    milestoneOrder: 1,
    project: "p1",
    projectId: "pid",
  });
  t.one.put("A-3", "Backlog", "inside", "", {
    milestone: "M6.4 Work set",
    milestoneOrder: 0,
    project: "p1",
    projectId: "pid",
  });
  t.one.put("A-4", "Backlog", "bare", "", { project: "p1", projectId: "pid" });
  const body = join(t.home, "b.md");
  writeFileSync(body, "## Goal\nx");
  const env = (who: Record<string, string> = {}) => ({
    env: { HOME: t.home, K1: "k1", K2: "k2", ...who },
  });
  const ms = (...a: string[]) => t.cli(["milestone", ...a, "--project", "p1"], env(EM));
  const create = (...extra: string[]) =>
    t.cli(
      [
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
        ...extra,
      ],
      env(),
    );
  const created = () => t.one.calls.filter((c) => c.op === "createCard");
  const list = (...a: string[]) => t.cli(["card", "list", ...a, "--project", "p1"], env());
  return { t, ms, create, created, list, env };
}

describe("a card with no --milestone takes the first milestone of the set", () => {
  test("card create uses the first item, by its full tracker name", async () => {
    const r = rig();
    await r.ms("add", "M6.4");
    await r.ms("add", "M9");
    expect((await r.create()).code).toBe(0);
    expect(r.created()).toMatchObject([{ milestone: "M6.4 Work set" }]);
  });

  test("--milestone still wins over the set", async () => {
    const r = rig();
    await r.ms("add", "M6.4");
    expect((await r.create("--milestone", "M9")).code).toBe(0);
    expect(r.created()).toMatchObject([{ milestone: "M9" }]);
  });

  test("followup file uses the first item, not the source card's milestone", async () => {
    const r = rig();
    await r.ms("add", "M6.4");
    r.t.seed("a deferred step");
    expect((await r.t.file("1")).code).toBe(0);
    expect(r.created()).toMatchObject([{ milestone: "M6.4 Work set" }]);
  });

  test("an empty set leaves both commands as before", async () => {
    const r = rig();
    r.t.seed("a deferred step");
    expect((await r.t.file("1")).code).toBe(0);
    expect(r.created()).toMatchObject([{ milestone: "M9" }]);
    expect((await r.create()).code).toBe(0);
    expect(r.created()[1]).toMatchObject({ milestone: "M6.4 Work set" });
  });
});

describe("the set and the old current_milestone", () => {
  test("the old value is copied once as the first item; a drop is not undone by a reload", async () => {
    const r = rig("M9");
    expect((await r.ms("show")).out).toBe("1. M9\n");
    const backlog = (await r.list("--backlog")).out;
    expect(backlog).toContain("A-2");
    expect(backlog).not.toContain("A-3");
    expect((await r.ms("add", "M6.4")).code).toBe(0);
    expect((await r.ms("show")).out).toBe("1. M9\n2. M6.4\n");
    await r.ms("drop", "M9");
    await r.ms("drop", "M6.4");
    expect((await r.ms("show")).out).toContain("every milestone is worked");
    expect((await r.ms("show")).out).not.toContain("M9");
  });
});

describe("the set filters the lists, not the reads", () => {
  test("backlog lists show only the set; --milestone and card show read an outside card", async () => {
    const r = rig();
    const all = (await r.list("--backlog")).out;
    expect(all).toContain("A-2");
    await r.ms("add", "M6.4");
    const only = (await r.list("--backlog")).out;
    expect(only).toContain("A-3");
    expect(only).not.toContain("A-2");
    expect(only).not.toContain("A-4");
    const outside = await r.list("--backlog", "--milestone", "M9");
    expect(outside.out).toContain("A-2");
    const shown = await r.t.cli(["card", "show", "A-2", "--project", "p1"], r.env());
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("outside");
  });
});
