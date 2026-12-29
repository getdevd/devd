import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps, InitLinearApi, InitLinearItem, InitRunner } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { MemoryTracker } from "../../../src/trackers/memory.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { acceptBypassMode, schedulerDeps } from "../../helpers/init-scheduler.ts";
import { tempDir } from "../../helpers/tmp.ts";

const RUNNER = (repo: string): InitRunner => ({
  os: "linux",
  has: () => true,
  claudeLoggedIn: async () => true,
  run: async (argv) => {
    if (argv[0] === "git" && argv[1] === "remote") {
      return { code: 0, stdout: "git@github.com:acme/widgets.git\n" };
    }
    if (argv[0] === "git" && argv[1] === "rev-parse") return { code: 0, stdout: `${repo}\n` };
    return { code: 0, stdout: '{"permissions":{"push":true}}' };
  },
});

const STATE_NAMES = ["Backlog", "Todo", "Ready", "In Progress", "In Review", "Done", "Canceled"];
const STATES = STATE_NAMES.map((name, i) => ({
  id: `s${i}`,
  name,
  type: name === "Backlog" ? "backlog" : name === "Canceled" ? "canceled" : "unstarted",
}));
const NAMES = {
  backlog: "Backlog",
  todo: "Todo",
  ready: "Ready",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
  canceled: "Canceled",
};

/** A tracker that holds projects and refuses a project or milestone it does not know. */
class StrictTracker extends FakeTracker {
  constructor() {
    super(STATES);
    this.strict = true;
    this.projectList = [
      { id: "pa", name: "Alpha", url: "https://stand.in/pa" },
      { id: "pb", name: "Beta", url: "https://stand.in/pb" },
    ];
    this.projectMilestones.set("pa", [{ id: "ma1", name: "M1", sortOrder: 1 }]);
    this.projectMilestones.set("pb", [
      { id: "mb1", name: "M1", sortOrder: 1 },
      { id: "mb2", name: "M2", sortOrder: 2 },
    ]);
  }
}

function linearApi(fake: MemoryTracker, teams: InitLinearItem[], made: string[]): InitLinearApi {
  return {
    workspace: async () => "ws",
    teams: async () => teams,
    createTeam: async (name) => {
      made.push(`team:${name}`);
      const team = { id: "tn", name, key: "NEW" };
      teams.push(team);
      return team;
    },
    projects: async () => fake.projectList.map((p) => ({ id: p.id, name: p.name })),
    createProject: async (_t, name) => {
      made.push(`project:${name}`);
      return { id: "px", name };
    },
    milestones: async (id) => (fake.projectMilestones.get(id) ?? []).map((m) => ({ ...m })),
    states: async () => STATE_NAMES.map((name) => ({ id: name, name })),
    createState: async (_t, name) => ({ id: name, name }),
  };
}

function setup(
  config: object,
  answers: { team: string; project: string; milestone: string },
  opts: { model?: boolean } = {},
) {
  const root = tempDir();
  acceptBypassMode(root);
  const dir = join(root, ".devd");
  mkdirSync(dir, { recursive: true });
  const cfg = join(dir, "config.json");
  // An earlier init step adds claude_model; a test may seed it, or leave it out.
  const seeded = opts.model === false ? config : { claude_model: "claude-sonnet-5-5", ...config };
  writeFileSync(cfg, `${JSON.stringify(seeded, null, 2)}\n`);
  writeFileSync(join(dir, "poll.env"), "LINEAR_API_KEY=k\n");
  const tracker = new StrictTracker();
  const teams: InitLinearItem[] = [{ id: "t", name: "Acme Co", key: "ACM" }];
  const made: string[] = [];
  const log = { out: "", err: "" };
  const base = depsFor(
    { home: root, clock: new FakeClock(1_000), env: { PATH: "/opt/bin:/usr/bin" } },
    (t) => (log.out += t),
    (t) => (log.err += t),
  );
  const deps: CliDeps = {
    ...base,
    ...schedulerDeps(),
    initRunner: RUNNER("/r/acme/widgets"),
    initKeyIo: { prompt: async () => "k", read: async () => null },
    initLinearIo: {
      ask: async (q) =>
        q.includes("Tracker")
          ? ""
          : q.includes("milestone")
            ? answers.milestone
            : q.includes("team")
              ? answers.team
              : answers.project,
      api: () => linearApi(tracker, teams, made),
    },
    tracker: () => tracker,
  };
  const go = async () => (await import("../../../src/cli/init.ts")).initCommand([], deps);
  const read = () => readFileSync(cfg, "utf8");
  return { go, log, tracker, made, read, config: () => JSON.parse(read()) };
}

const CONN = { kind: "linear", workspace: "ws", api_key_env: "LINEAR_API_KEY", states: NAMES };
const none = { connections: { main: { ...CONN, team: "ACM" } } };
const cardsOf = (t: StrictTracker) => [...t.cards.values()];

test("a team named Acme Co with key ACM is written as ACM", async () => {
  const w = setup({}, { team: "Acme Co", project: "Alpha", milestone: "" });
  expect(await w.go()).toBe(0);
  expect(w.config().connections.main.team).toBe("ACM");
});

test("a created team is written by its key", async () => {
  const w = setup({}, { team: "Fresh", project: "Alpha", milestone: "" });
  expect(await w.go()).toBe(0);
  expect(w.made).toContain("team:Fresh");
  expect(w.config().connections.main.team).toBe("NEW");
});

test("a config that holds the key keeps it and creates no team", async () => {
  const w = setup(none, { team: "ignored", project: "Alpha", milestone: "" });
  expect(await w.go()).toBe(0);
  expect(w.config().connections.main.team).toBe("ACM");
  expect(w.made.filter((m) => m.startsWith("team:"))).toEqual([]);
});

test("a project scope writes the project id only, and no current_milestone", async () => {
  const w = setup(none, { team: "", project: "Alpha", milestone: "" });
  expect(await w.go()).toBe(0);
  const project = w.config().projects.Alpha;
  expect(project.owns).toEqual({ projects: ["pa"] });
  expect(project.tracker_project).toBe("Alpha");
  expect(project.current_milestone).toBeUndefined();
  expect(w.log.out).toContain('scope: project "Alpha"');
  expect(cardsOf(w.tracker).map((c) => [c.project, c.milestone, c.state.name])).toEqual([
    ["Alpha", null, "Canceled"],
  ]);
});

test("a milestone scope writes the id of the milestone of the named project", async () => {
  const w = setup(none, { team: "", project: "Beta", milestone: "M1" });
  expect(await w.go()).toBe(0);
  const project = w.config().projects.Beta;
  expect(project.owns).toEqual({ milestones: ["mb1"] });
  expect(project.current_milestone).toBe("M1");
  expect(project.tracker_project).toBe("Beta");
  expect(w.log.out).toContain('scope: milestone "M1" of project "Beta"');
  expect(cardsOf(w.tracker).map((c) => [c.project, c.milestone, c.state.name])).toEqual([
    ["Beta", "M1", "Canceled"],
  ]);
});

test("a repo held under another devd project name gets the Linear project name", async () => {
  const held = { ...none, projects: { Old: { repo: "/r/acme/widgets", connection: "main" } } };
  const w = setup(held, { team: "", project: "Beta", milestone: "M2" });
  expect(await w.go()).toBe(0);
  expect(w.config().projects.Old.tracker_project).toBe("Beta");
  expect(w.config().projects.Old.owns).toEqual({ milestones: ["mb2"] });
  expect(cardsOf(w.tracker).map((c) => c.project)).toEqual(["Beta"]);
});

test("refusal: a milestone the project does not have stops init and writes nothing", async () => {
  const w = setup(none, { team: "", project: "Alpha", milestone: "M9" });
  const before = w.read();
  expect(await w.go()).toBe(1);
  expect(w.log.err).toContain("M1");
  expect(w.read()).toBe(before);
  expect(cardsOf(w.tracker)).toEqual([]);
});

test("refusal: a project that owns a team is not widened or replaced", async () => {
  const held = {
    ...none,
    projects: {
      Alpha: { repo: "/r/acme/widgets", connection: "main", owns: { teams: ["ACM"] } },
    },
  };
  const w = setup(held, { team: "", project: "Alpha", milestone: "M1" });
  const before = w.read();
  expect(await w.go()).toBe(1);
  expect(w.log.err).toContain('"teams"');
  expect(w.log.err).toContain('milestone "M1"');
  expect(w.read()).toBe(before);
  expect(cardsOf(w.tracker)).toEqual([]);
});

test("refusal: a second run with the same answers leaves config.json as it is", async () => {
  const w = setup(none, { team: "", project: "Beta", milestone: "M1" });
  expect(await w.go()).toBe(0);
  const first = w.read();
  expect(await w.go()).toBe(0);
  expect(w.read()).toBe(first);
});

test("a project scope drops a current_milestone the project held", async () => {
  const held = {
    ...none,
    projects: {
      Old: { repo: "/r/acme/widgets", connection: "main", current_milestone: "M1" },
    },
  };
  const w = setup(held, { team: "", project: "Alpha", milestone: "" });
  expect(await w.go()).toBe(0);
  expect(w.config().projects.Old.current_milestone).toBeUndefined();
  expect(w.config().projects.Old.owns).toEqual({ projects: ["pa"] });
});

test("refusal: a scope conflict leaves config.json as found, even when states were missing", async () => {
  const bare = { connections: { main: { ...CONN, states: {}, team: "ACM" } } };
  const held = {
    ...bare,
    projects: {
      Alpha: { repo: "/r/acme/widgets", connection: "main", owns: { teams: ["ACM"] } },
    },
  };
  const w = setup(held, { team: "", project: "Alpha", milestone: "M1" });
  const before = w.read();
  expect(await w.go()).toBe(1);
  expect(w.read()).toBe(before);
});

test("refusal: a scope conflict keeps a config that lacks claude_model as found", async () => {
  const held = {
    ...none,
    projects: {
      Alpha: { repo: "/r/acme/widgets", connection: "main", owns: { teams: ["ACM"] } },
    },
  };
  const w = setup(held, { team: "", project: "Alpha", milestone: "M1" }, { model: false });
  const before = w.read();
  expect(await w.go()).toBe(1);
  expect(w.read()).toBe(before);
});
