import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as cards from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];

function rig(opts: { current?: string; open?: string[]; existing?: string[] } = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const config = {
    connections: {
      one: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "DEVD_TEST_KEY",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: {
      p1: {
        repo: "/r/r/one",
        connection: "one",
        ...(opts.current === undefined ? {} : { current_milestone: opts.current }),
      },
    },
  } satisfies Config;
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const fake = new FakeTracker(STATES);
  fake.projectList = [{ id: "pid", name: "p1", url: "u" }];
  const names = opts.existing ?? opts.open ?? [];
  fake.projectMilestones.set(
    "pid",
    names.map((name, i) => ({ id: `m${i}`, name, sortOrder: i })),
  );
  (opts.open ?? []).forEach((name, i) => {
    fake.put(`A-${i + 1}`, "Todo", `open ${i}`, "", {
      milestone: name,
      milestoneOrder: i,
      project: "p1",
      projectId: "pid",
    });
  });
  const { factory } = fakeFactory({ one: fake });
  const body = join(home, "b.md");
  writeFileSync(body, "## Goal\nx");
  const run = async (argv: readonly string[]) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, DEVD_TEST_KEY: "k" },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  };
  const create = (...extra: string[]) =>
    run([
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
    ]);
  const created = () => fake.calls.filter((c) => c.op === "createCard");
  return { fake, run, create, created, home, factory, config };
}

describe("devd card create milestone", () => {
  test("a configured current milestone is the default", async () => {
    const r = rig({ current: "M2", existing: ["M1", "M2"] });
    const res = await r.create();
    expect(res.code).toBe(0);
    expect(r.created()).toMatchObject([{ milestone: "M2" }]);
  });

  test("without config the first open milestone is the default", async () => {
    const r = rig({ open: ["M5", "M6"] });
    const res = await r.create();
    expect(res.code).toBe(0);
    expect(r.created()).toMatchObject([{ milestone: "M5" }]);
  });

  test("--milestone beats the current milestone", async () => {
    const r = rig({ current: "M2", existing: ["M1", "M2"] });
    const res = await r.create("--milestone", "M1");
    expect(res.code).toBe(0);
    expect(r.created()).toMatchObject([{ milestone: "M1" }]);
  });

  test("an unknown --milestone fails like set-milestone and makes no card", async () => {
    const r = rig({ current: "M2", existing: ["M1", "M2"] });
    r.fake.milestoneNames = ["M1", "M2"];
    r.fake.put("A-9", "Todo", "x", "", { project: "p1" });
    const set = await r.run(["card", "set-milestone", "A-9", "Nope", "--project", "p1"]);
    const res = await r.create("--milestone", "Nope");
    expect(res.code).toBe(1);
    expect(res.err).toBe(set.err);
    expect(res.err).toContain('no milestone named "Nope"');
    expect(r.created()).toEqual([]);
  });

  test("no configured and no open milestone makes a card without one and says so", async () => {
    const r = rig();
    const res = await r.create();
    expect(res.code).toBe(0);
    expect(res.out).toContain("the card has no milestone");
    expect(r.created()).toMatchObject([{ milestone: null }]);
  });

  test("a configured milestone the tracker lacks fails and makes no card", async () => {
    const r = rig({ current: "Gone", existing: ["M1"] });
    const res = await r.create();
    expect(res.code).toBe(1);
    expect(res.err).toContain('no milestone named "Gone"');
    expect(r.created()).toEqual([]);
  });

  test("a failed milestone lookup fails and makes no card", async () => {
    const r = rig({ open: ["M5"] });
    r.fake.failOps.add("openMilestones");
    const res = await r.create();
    expect(res.code).toBe(1);
    expect(res.err).toContain("request failed");
    expect(res.err).not.toContain("no milestone named");
    expect(r.created()).toEqual([]);
  });
});

describe("one current-milestone resolver", () => {
  const states: [string, Parameters<typeof rig>[0], string | null][] = [
    ["a configured name", { current: "M2", existing: ["M2"] }, "M2"],
    ["two open milestones", { open: ["M5", "M6"] }, "M5"],
    ["no milestone", {}, null],
  ];
  for (const [label, opts, want] of states) {
    test(`create calls the exported resolver: ${label}`, async () => {
      const r = rig(opts);
      expect(cards.resolveCurrentMilestone).toBeDefined();
      const spy = spyOn(cards, "resolveCurrentMilestone");
      try {
        const res = await r.create();
        expect(res.code).toBe(0);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(await spy.mock.results[0]?.value).toEqual({ ok: true, value: want });
      } finally {
        spy.mockRestore();
      }
    });
  }
});
