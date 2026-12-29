import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps, InitLinearApi, InitRunner } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { asCredential } from "../../../src/trackers/tracker.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { acceptBypassMode, schedulerDeps } from "../../helpers/init-scheduler.ts";
import { tempDir } from "../../helpers/tmp.ts";

const RUNNER: InitRunner = {
  os: "linux",
  has: () => true,
  claudeLoggedIn: async () => true,
  run: async (argv) => {
    if (argv[0] === "git" && argv[1] === "remote") {
      return { code: 0, stdout: "git@github.com:acme/widgets.git\n" };
    }
    if (argv[0] === "git" && argv[1] === "rev-parse")
      return { code: 0, stdout: "/r/acme/widgets\n" };
    return { code: 0, stdout: '{"permissions":{"push":true}}' };
  },
};

const STATE_NAMES = ["Backlog", "Todo", "Ready", "In Progress", "In Review", "Done", "Canceled"];
const TYPES: Record<string, string> = {
  Backlog: "backlog",
  Canceled: "canceled",
  Done: "completed",
};
const STATES = STATE_NAMES.map((name, i) => ({
  id: `s${i}`,
  name,
  type: TYPES[name] ?? "unstarted",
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

/** A Linear API where every team, project and state already exists. */
const LINEAR: InitLinearApi = {
  workspace: async () => "ws",
  teams: async () => [{ id: "t", name: "Team", key: "TEA" }],
  createTeam: async () => ({ id: "t", name: "Team", key: "TEA" }),
  projects: async () => [{ id: "p", name: "Proj" }],
  createProject: async () => ({ id: "p", name: "Proj" }),
  milestones: async () => [],
  states: async () => STATE_NAMES.map((name) => ({ id: name, name })),
  createState: async (_t, name) => ({ id: name, name }),
};

function setup(config: object, opts: { fail?: "createCard" | "setState"; right?: string } = {}) {
  const root = tempDir();
  acceptBypassMode(root);
  const dir = join(root, ".devd");
  mkdirSync(dir, { recursive: true });
  const cfg = join(dir, "config.json");
  writeFileSync(cfg, JSON.stringify(config));
  writeFileSync(join(dir, "poll.env"), "LINEAR_API_KEY=right\n");
  const fake = new FakeTracker(STATES);
  if (opts.fail !== undefined) fake.failOps.add(opts.fail);
  const keys: { op: string; key: string }[] = [];
  const log = { out: "", err: "" };
  const base = depsFor(
    {
      home: root,
      clock: new FakeClock(1_000),
      env: { PATH: "/opt/bin:/usr/bin", LINEAR_API_KEY: "wrong" },
    },
    (t) => (log.out += t),
    (t) => (log.err += t),
  );
  const tracker = new Proxy(fake, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (typeof v !== "function") return v;
      return (...a: unknown[]) => {
        if (prop === "createCard" || prop === "setState") {
          keys.push({ op: String(prop), key: key.current });
        }
        return v.apply(target, a);
      };
    },
  });
  const key = { current: "" };
  const deps: CliDeps = {
    ...base,
    ...schedulerDeps(),
    initRunner: RUNNER,
    initKeyIo: { prompt: async () => "k", read: async () => null },
    initLinearIo: {
      ask: async (q) =>
        q.includes("Tracker")
          ? ""
          : q.includes("team")
            ? "Team"
            : q.includes("milestone")
              ? ""
              : "Proj",
      api: () => LINEAR,
    },
    tracker: (_n, _c, credential) => {
      const apiKey = asCredential(credential).apiKey;
      key.current = apiKey;
      if (apiKey !== (opts.right ?? "right")) throw new Error("wrong key");
      return tracker;
    },
  };
  const go = async () => {
    const mod = await import("../../../src/cli/init.ts").catch(() => null);
    expect(mod?.initCommand).toBeDefined();
    return (mod?.initCommand ?? (async () => -1))([], deps);
  };
  const config_ = () => JSON.parse(readFileSync(cfg, "utf8"));
  return { go, log, fake, keys, config: config_ };
}

const CONN = {
  kind: "linear",
  workspace: "ws",
  team: "Team",
  api_key_env: "LINEAR_API_KEY",
  states: NAMES,
};
const BASE = { connections: { main: CONN } };

test("init checks one write with the poll.env key and binds the repo", async () => {
  const w = setup(BASE);
  const code = await w.go();
  expect(w.log.err).toBe("");
  expect(code).toBe(0);
  expect(w.keys).toEqual([
    { op: "createCard", key: "right" },
    { op: "setState", key: "right" },
  ]);
  const canceled = [...w.fake.cards.values()].map((c) => c.state.name);
  expect(canceled).toEqual(["Canceled"]);
  expect(w.config().projects).toEqual({
    Proj: {
      repo: "/r/acme/widgets",
      connection: "main",
      owns: { projects: ["p"] },
      tracker_project: "Proj",
    },
  });
  expect(w.log.out).toContain("bound acme/widgets to connection main");
});

test("a refused create exits 1, names the create step and binds nothing", async () => {
  const w = setup(BASE, { fail: "createCard" });
  expect(await w.go()).toBe(1);
  expect(w.log.err).toContain("the create step failed");
  expect(w.config().projects).toBeUndefined();
});

test("a refused move exits 1, names the move step and the card id, and binds nothing", async () => {
  const w = setup(BASE, { fail: "setState" });
  expect(await w.go()).toBe(1);
  const id = [...w.fake.cards.keys()][0] ?? "none";
  expect(id).not.toBe("none");
  expect(w.log.err).toContain("the move step failed");
  expect(w.log.err).toContain(id);
  expect(w.config().projects).toBeUndefined();
});

test("a repo bound to another connection stops init; the same binding stays", async () => {
  const other = {
    connections: { main: CONN, side: CONN },
    projects: { Old: { repo: "/r/acme/widgets", connection: "side" } },
  };
  const a = setup(other);
  expect(await a.go()).toBe(1);
  expect(a.log.err).toContain("side");
  expect(a.log.err).toContain("main");
  expect(a.config().projects).toEqual(other.projects);

  const same = { ...BASE, projects: { Old: { repo: "/r/acme/widgets", connection: "main" } } };
  const b = setup(same);
  expect(await b.go()).toBe(0);
  // The binding stays, and a project with no scope gets the named project.
  expect(b.config().projects).toEqual({
    Old: {
      repo: "/r/acme/widgets",
      connection: "main",
      owns: { projects: ["p"] },
      tracker_project: "Proj",
    },
  });
});

test("a project name held by another repo stops init and binds nothing", async () => {
  const cfg = { ...BASE, projects: { Proj: { repo: "/r/acme/other", connection: "main" } } };
  const w = setup(cfg);
  expect(await w.go()).toBe(1);
  expect(w.log.err).toContain("acme/other");
  expect(w.config().projects).toEqual(cfg.projects);
});
