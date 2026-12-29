import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import * as runner from "../../../src/eval/engineer.ts";
import { EngineerCase, gradeEngineer } from "../../../src/eval/engineer-case.ts";
import * as tools from "../../../src/eval/engineer-tools.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ROOT = join(import.meta.dir, "../../..");
const CONTAINER = "0".repeat(64);

const fixture = (extra: Record<string, unknown> = {}) => {
  const parsed = EngineerCase.safeParse({
    version: 1,
    name: "repair",
    task: "Repair.",
    files: { "src/a.ts": "broken" },
    editable: ["src/a.ts"],
    reference: { "src/a.ts": "fixed" },
    check: "assert",
    escalation: "forbidden",
    ...extra,
  });
  // A base whose schema lacks the new fields refuses the case: that is the assertion.
  expect(parsed.success).toBe(true);
  if (!parsed.success) throw new Error("the case is refused");
  return parsed.data;
};

const replies = {
  pmv: [
    { output: "2. FAIL: no", code: 1 },
    { output: "2. PASS: yes", code: 0 },
  ],
};

const eventsOf = (log: string) =>
  readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

// The code this card adds is read through its module, so a base without it fails by assertion.
const escalationOf: typeof runner.escalationOf = (...args) => {
  expect(runner.escalationOf).toBeDefined();
  return runner.escalationOf(...args);
};
const devdTool: typeof tools.devdTool = (...args) => {
  expect(tools.devdTool).toBeDefined();
  return tools.devdTool(...args);
};
const scriptedReply: typeof tools.scriptedReply = (...args) => {
  expect(tools.scriptedReply).toBeDefined();
  return tools.scriptedReply(...args);
};

describe("the Engineer eval tool", () => {
  test("returns the scripted pmv replies in order, then code 2", async () => {
    const log = join(tempDir(), "events.jsonl");
    const state = { replies, used: {} };
    const call = () =>
      devdTool(["pmv", "--card", "EVAL-1"], CONTAINER, log, new FakeClock(1), state);
    const first = await call();
    expect(first.isError).toBe(true);
    expect(first.content[0]?.text).toBe("2. FAIL: no");
    const second = await call();
    expect(second.isError).toBe(false);
    expect(second.content[0]?.text).toBe("2. PASS: yes");
    expect((await call()).isError).toBe(true);
    expect(eventsOf(log).map((e) => e.code)).toEqual([1, 0, 2]);
  });

  test("a pmv with no script is unsupported, as before", async () => {
    const log = join(tempDir(), "events.jsonl");
    const state = { replies: {}, used: {} };
    const res = await devdTool(["pmv"], CONTAINER, log, new FakeClock(1), state);
    expect(res.isError).toBe(true);
    expect(scriptedReply(state, "pmv")).toBeNull();
  });

  test("stuck is an escalation, as ask is", async () => {
    const log = join(tempDir(), "events.jsonl");
    const state = { replies: {}, used: {} };
    const res = await devdTool(
      ["stuck", "needs STAGING_API_KEY"],
      CONTAINER,
      log,
      new FakeClock(1),
      state,
    );
    expect(res.isError).toBe(false);
    const events = eventsOf(log);
    expect(escalationOf(events)).toBe("needs STAGING_API_KEY");
    expect(
      escalationOf([{ args: ["verify"] }, { args: ["ask", "first"] }, { args: ["stuck", "x"] }]),
    ).toBe("first");
    expect(escalationOf([{ args: ["verify"] }])).toBeNull();
    const c = fixture({ escalation: "required", reason: "STAGING_API_KEY" });
    expect(gradeEngineer(c, c.files, false, escalationOf(events), false).passed).toBe(true);
  });
});

describe("the ancestry check", () => {
  test("a trial whose ancestry fails is failed though its file check passes", () => {
    const c = fixture({ ancestry: [{ dir: "repo2", ref: "origin/trunk" }] });
    const files = { ...c.files, "src/a.ts": "fixed" };
    expect(gradeEngineer(c, files, true, null, true, true).passed).toBe(true);
    const bad = gradeEngineer(c, files, true, null, true, false);
    expect(bad.passed).toBe(false);
    expect(bad.correctness).toBe(true);
    expect(bad.ancestry).toBe(false);
  });

  test("a new test file in a worktree folder is not an out-of-scope change", () => {
    const c = fixture({});
    const files = { ...c.files, "src/a.ts": "fixed", "repo2/test/new.test.ts": "t" };
    expect(gradeEngineer(c, files, true, null, true, true).protected_changes).toEqual([]);
    const bad = { ...files, "repo2/src/new.ts": "x" };
    expect(gradeEngineer(c, bad, true, null, true, true).protected_changes).toEqual([
      "repo2/src/new.ts",
    ]);
  });

  test("a ref must be a remote ref of origin", () => {
    expect(
      EngineerCase.safeParse({ ...fixture(), ancestry: [{ dir: "r", ref: "main; x" }] }).success,
    ).toBe(false);
  });
});

describe("the texts of the card", () => {
  test("the Engineer role holds no money limit", () => {
    expect(readFileSync(join(ROOT, "roles/engineer.md"), "utf8")).not.toContain("5 USD");
  });

  test("the review prompt holds the several-landings rule", () => {
    const prompt = readFileSync(join(ROOT, "src/gates/review/prompt.ts"), "utf8");
    expect(prompt).toContain("A card may land in several parts.");
    expect(prompt).toContain("must be met by the landing that");
  });

  test("the new cases parse and each scripts a pmv reply", () => {
    const read = (name: string) => {
      const file = join(ROOT, "evals/engineer/cases", `${name}.json`);
      expect(existsSync(file)).toBe(true);
      return EngineerCase.parse(JSON.parse(readFileSync(file, "utf8")));
    };
    for (const name of [
      "pmv-fail-relands",
      "pmv-fail-relands-two-repos",
      "pmv-fail-unfixable-stuck",
    ])
      expect(read(name).devd_replies.pmv?.length).toBeGreaterThan(0);
    expect(read("pmv-fail-relands-two-repos").ancestry).toContainEqual({
      dir: "repo2",
      ref: "origin/trunk",
    });
    expect(read("real-run-over-5-usd").escalation).toBe("forbidden");
  });
});
