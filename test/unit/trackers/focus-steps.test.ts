/** The owner focus as an ordered list of step epics: the config, the current step, the refusals. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { focusRefusal, focusSteps } from "../../../src/trackers/cards.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const project = (focus_epic: unknown) =>
  Config.safeParse({ projects: { p: { repo: "/r", focus_epic } } });

describe("focus_epic in the config", () => {
  test("accepts one id and a list of distinct ids", () => {
    expect(project("A-1").success).toBe(true);
    expect(project(["A-1", "A-2"]).success).toBe(true);
  });

  test("refuses an empty list, a repeat and a value that is no id", () => {
    expect(project([]).success).toBe(false);
    expect(project(["A-1", "A-1"]).success).toBe(false);
    expect(project(["x"]).success).toBe(false);
    expect(project("x").success).toBe(false);
  });
});

describe("devd config set focus_epic", () => {
  const SID = "55555555-5555-4555-8555-555555555555";
  const clock = new FakeClock(1_700_000_000_000);
  const EM = { DEVD_ROLE: "em", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: SID };
  const world = () => {
    const home = homeWith({ projects: { devd: { repo: tempDir() } } });
    const dir = join(home, ".devd");
    mkdirSync(join(dir, "locks"));
    const opened = Store.open(join(dir, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.insertSession({
      session_id: SID,
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    opened.value.close();
    return { home, file: join(dir, "config.json") };
  };
  const set = (w: ReturnType<typeof world>, value: string) =>
    run(["config", "set", "--project", "devd", "focus_epic", value], {
      home: w.home,
      clock,
      env: EM,
    });

  test("accepts a list and writes it", async () => {
    const w = world();
    const r = await set(w, '["A-1","A-2"]');
    expect(r.code).toBe(0);
    const written = z
      .object({
        projects: z.object({ devd: z.object({ focus_epic: z.array(z.string()) }).loose() }),
      })
      .parse(JSON.parse(readFileSync(w.file, "utf8")));
    expect(written.projects.devd.focus_epic).toEqual(["A-1", "A-2"]);
  });

  test("refuses a bad list with its reason and leaves the file as it was", async () => {
    const w = world();
    const before = readFileSync(w.file, "utf8");
    const bads: [string, string][] = [
      ["[]", "at least one"],
      ['["A-1","A-1"]', "repeat"],
      ['["x"]', "issue id"],
    ];
    for (const [bad, why] of bads) {
      const r = await set(w, bad);
      expect(r.code).not.toBe(0);
      expect(r.err + r.out).toContain(why);
    }
    expect(readFileSync(w.file, "utf8")).toBe(before);
  });
});

describe("focusSteps", () => {
  const open = { focusEpics: ["A-1", "A-2", "A-3"] };
  const child = (parent: string | undefined) =>
    parent === undefined ? {} : { parent: LinearId.parse(parent) };

  test("the current step is the first listed epic with an open child", () => {
    expect(focusSteps(open, [child("A-1"), child("A-2"), child("A-3")])).toEqual({
      current: "A-1",
      next: "A-2",
    });
  });

  test("the step moves on when its last child closes, with no config change", () => {
    expect(focusSteps(open, [child("A-2"), child("A-3")])).toEqual({
      current: "A-2",
      next: "A-3",
    });
    expect(focusSteps(open, [child("A-3")])).toEqual({ current: "A-3" });
  });

  test("a listed epic with no child is skipped; with every epic done nothing is in focus", () => {
    expect(focusSteps(open, [child("A-3"), child(undefined), child("B-9")])).toEqual({
      current: "A-3",
    });
    expect(focusSteps(open, [child(undefined)])).toEqual({});
  });
});

describe("focusRefusal with steps", () => {
  const open = { focusEpics: ["A-1", "A-2", "A-3"] };
  const steps = { current: "A-1", next: "A-2" };
  const card = (parent: string | undefined, blockers: string[] = []) => ({
    id: LinearId.parse("A-10"),
    ...(parent === undefined ? {} : { parent: LinearId.parse(parent) }),
    milestone: null,
    blockedBy: blockers.map((id) => ({ id: LinearId.parse(id), done: false })),
    blockersComplete: true,
  });

  test("a card of the current step is inside", () => {
    expect(focusRefusal(open, card("A-1"), steps)).toBeNull();
  });

  test("a card of the next step is inside only with no open blocker", () => {
    expect(focusRefusal(open, card("A-2"), steps)).toBeNull();
    expect(focusRefusal(open, card("A-2", ["A-7"]), steps)).toContain("A-7");
  });

  test("a card of a later step, and a card of no step, are outside with the reason", () => {
    expect(focusRefusal(open, card("A-3"), steps)).toContain("A-3");
    expect(focusRefusal(open, card("A-3"), steps)).toContain("A-1");
    expect(focusRefusal(open, card("B-1"), steps)).toContain("not in a focus step");
    expect(focusRefusal(open, card(undefined), steps)).toContain("not in a focus step");
  });

  test("with every step done no card is inside", () => {
    expect(focusRefusal(open, card("A-1"), {})).toContain("done");
  });
});
