import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const UUID_B = "bbbbbbbb-2222-3333-4444-555555555555";
const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

function setup(trackerProject?: string) {
  const fake = new FakeTracker([{ id: "todo", name: "Todo" }]);
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        one: { kind: "linear", workspace: "w", team: "A", api_key_env: "DEVD_TEST_KEY", states },
      },
      projects: {
        p: {
          repo: "/r/o/one",
          connection: "one",
          ...(trackerProject === undefined ? {} : { tracker_project: trackerProject }),
        },
      },
    }),
  );
  const { factory } = fakeFactory({ one: fake });
  async function cli(argv: readonly string[]) {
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
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const code = await main(["tracker", ...argv, "--project", "p"], deps);
    return { code, out, err };
  }
  expect(typeof fake.projects).toBe("function");
  return { fake, cli };
}

const proj = (name: string, id = `id-${name}`) => ({ id, name, url: `https://l/${name}` });

describe("devd tracker projects", () => {
  test("prints one line per project, or JSON", async () => {
    const { fake, cli } = setup();
    fake.projectList = [proj("A"), proj("B"), proj("C")];
    expect((await cli(["projects"])).out).toBe("id-A  A\nid-B  B\nid-C  C\n");
    const json = JSON.parse((await cli(["projects", "--json"])).out);
    expect(json.map((p: { id: string; name: string }) => [p.id, p.name])).toEqual([
      ["id-A", "A"],
      ["id-B", "B"],
      ["id-C", "C"],
    ]);
  });

  test("an empty list prints nothing and exits 0", async () => {
    const { cli } = setup();
    expect(await cli(["projects"])).toEqual({ code: 0, out: "", err: "" });
    expect((await cli(["projects", "--json"])).out).toBe("[]\n");
  });

  test("a failing tracker exits 1 with stderr only", async () => {
    const { fake, cli } = setup();
    fake.failWith = { kind: "request-failed", detail: "down" };
    const res = await cli(["projects"]);
    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toContain("down");
  });
});

describe("devd tracker milestones", () => {
  function withMilestones(trackerProject?: string) {
    const s = setup(trackerProject);
    s.fake.projectList = [proj("Bee"), proj("Bee 2"), proj("bee"), proj("p")];
    s.fake.projectMilestones.set("id-Bee", [
      { id: "m2", name: "second", sortOrder: 2 },
      { id: "m1", name: "first", sortOrder: 1 },
    ]);
    s.fake.projectMilestones.set("id-p", [{ id: "mp", name: "own", sortOrder: 7 }]);
    return s;
  }

  test("reads the configured tracker project, lowest sortOrder first", async () => {
    const { fake, cli } = withMilestones("Bee");
    expect((await cli(["milestones"])).out).toBe("1  first\n2  second\n");
    expect(fake.calls.map((c) => c.op)).toEqual(["projects", "milestones"]);
    expect(fake.calls[1]).toEqual({ op: "milestones", projectId: "id-Bee" });
    const json = JSON.parse((await cli(["milestones", "--json"])).out);
    expect(json).toEqual([
      { id: "m1", name: "first", sortOrder: 1 },
      { id: "m2", name: "second", sortOrder: 2 },
    ]);
  });

  test("a failing tracker exits 1 with stderr only", async () => {
    const { fake, cli } = withMilestones("Bee");
    fake.failOps.add("milestones");
    fake.failOnlyWith = { kind: "request-failed", detail: "down" };
    const res = await cli(["milestones"]);
    expect(fake.calls.map((c) => c.op)).toEqual(["projects", "milestones"]);
    expect([res.code, res.out]).toEqual([1, ""]);
    expect(res.err).toContain("down");
  });

  test("a UUID flag skips projects(); a name is exact", async () => {
    const { fake, cli } = withMilestones("Bee 2");
    await cli(["milestones", "--tracker-project", UUID_B]);
    expect(fake.calls).toEqual([{ op: "milestones", projectId: UUID_B }]);
    fake.calls.length = 0;
    expect((await cli(["milestones", "--tracker-project", "Bee"])).out).toBe(
      "1  first\n2  second\n",
    );
    expect(fake.calls[1]).toEqual({ op: "milestones", projectId: "id-Bee" });
  });

  test("two matches exit 1 and print both ids; none lists the names", async () => {
    const { fake, cli } = withMilestones();
    fake.projectList = [proj("X", "x1"), proj("X", "x2")];
    const two = await cli(["milestones", "--tracker-project", "X"]);
    expect(two.code).toBe(1);
    expect(two.err).toContain("x1");
    expect(two.err).toContain("x2");
    const none = await cli(["milestones", "--tracker-project", "Y"]);
    expect(none.code).toBe(1);
    expect(none.err).toContain("X (x1)");
  });

  test("without a setting or flag it looks up the devd project's name", async () => {
    const { fake, cli } = withMilestones();
    expect((await cli(["milestones"])).out).toBe("7  own\n");
    fake.projectList = [proj("Bee")];
    const none = await cli(["milestones"]);
    expect(none.code).toBe(1);
    expect(none.err).toContain("Bee");
  });
});

describe("resolveTrackerProject", () => {
  test("a name gives its id; a UUID is used as it is", async () => {
    const mod = await import("../../../src/cli/tracker.ts").catch(() => null);
    expect(mod?.resolveTrackerProject).toBeDefined();
    const resolveTrackerProject = mod?.resolveTrackerProject;
    if (resolveTrackerProject === undefined) return;
    const { fake } = setup();
    fake.projectList = [proj("Bee")];
    expect(await resolveTrackerProject(fake, "Bee")).toEqual({ ok: true, value: "id-Bee" });
    expect(await resolveTrackerProject(fake, UUID_B)).toEqual({ ok: true, value: UUID_B });
  });
});
