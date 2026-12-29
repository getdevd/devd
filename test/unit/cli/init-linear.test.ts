import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps, InitLinearApi, InitRunner } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { acceptBypassMode, schedulerDeps } from "../../helpers/init-scheduler.ts";
import { tempDir } from "../../helpers/tmp.ts";

const RUNNER: InitRunner = {
  os: "linux",
  has: () => true,
  claudeLoggedIn: async () => true,
  run: async () => ({ code: 0, stdout: '{"permissions":{"push":true}}' }),
};

type Item = { id: string; name: string; type?: string; key?: string };
type Stub = {
  teams: Item[];
  projects: Item[];
  states: Item[];
  creates: string[];
  failOn: string | null;
  failAt: number | null;
};

function stub(over: Partial<Stub> = {}): Stub {
  return { teams: [], projects: [], states: [], creates: [], failOn: null, failAt: null, ...over };
}

function api(s: Stub): InitLinearApi {
  let n = 0;
  const call = (what: string): void => {
    n += 1;
    if (s.failOn === what && (s.failAt === null || s.failAt === n)) throw new Error(`boom ${what}`);
  };
  const add = (list: Item[], name: string, type?: string): Item => {
    const item = {
      id: `i${list.length + s.creates.length}`,
      name,
      ...(type ? { type } : {}),
      ...(list === s.teams ? { key: name.slice(0, 3).toUpperCase() } : {}),
    };
    list.push(item);
    s.creates.push(type ? `${what(list)}:${name}:${type}` : `${what(list)}:${name}`);
    return item;
  };
  const what = (list: Item[]) =>
    list === s.teams ? "team" : list === s.projects ? "project" : "state";
  return {
    workspace: async () => {
      call("auth");
      return "ws";
    },
    teams: async () => s.teams,
    createTeam: async (name) => {
      call("team");
      return add(s.teams, name);
    },
    projects: async () => s.projects,
    createProject: async (_t, name) => {
      call("project");
      return add(s.projects, name);
    },
    milestones: async () => [],
    states: async () => s.states,
    createState: async (_t, name, type) => {
      call("state");
      return add(s.states, name, type);
    },
  };
}

function setup(s: Stub, config: object = {}) {
  const root = tempDir();
  acceptBypassMode(root);
  const dir = join(root, ".devd");
  mkdirSync(dir, { recursive: true });
  const cfg = join(dir, "config.json");
  writeFileSync(cfg, JSON.stringify(config));
  writeFileSync(join(dir, "poll.env"), "LINEAR_API_KEY=k\n");
  const log = { out: "", err: "" };
  const base = depsFor(
    { home: root, clock: new FakeClock(1_000), env: { PATH: "/opt/bin:/usr/bin" } },
    (t) => (log.out += t),
    (t) => (log.err += t),
  );
  const answers = ["Team", "Proj"];
  const deps: CliDeps = {
    ...base,
    ...schedulerDeps(),
    initRunner: RUNNER,
    initKeyIo: { prompt: async () => "k", read: async () => null },
    initLinearIo: {
      ask: async (q) =>
        q.includes("milestone") || q.includes("Tracker") ? "" : (answers.shift() ?? ""),
      api: () => api(s),
    },
  };
  const go = async () => {
    answers.splice(0, answers.length, "Team", "Proj");
    const mod = await import("../../../src/cli/init.ts").catch(() => null);
    expect(mod?.initCommand).toBeDefined();
    return (mod?.initCommand ?? (async () => -1))([], deps);
  };
  const Conns = z.record(
    z.string(),
    z.looseObject({ workspace: z.string(), states: z.record(z.string(), z.string()) }),
  );
  const conn = () => {
    const raw = JSON.parse(readFileSync(cfg, "utf8"));
    return raw.connections === undefined ? null : Conns.parse(raw.connections);
  };
  return { go, log, conn };
}

const NAMES = {
  backlog: "Backlog",
  todo: "Todo",
  ready: "Ready",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
  canceled: "Canceled",
};

test("init creates the team, project and seven typed states and writes the connection", async () => {
  const s = stub();
  const w = setup(s);
  expect(await w.go()).toBe(0);
  expect(s.creates).toEqual([
    "team:Team",
    "project:Proj",
    "state:Backlog:backlog",
    "state:Todo:unstarted",
    "state:Ready:unstarted",
    "state:In Progress:started",
    "state:In Review:started",
    "state:Done:completed",
    "state:Canceled:canceled",
  ]);
  expect(w.conn()).toEqual({
    main: {
      kind: "linear",
      workspace: "ws",
      team: "TEA",
      api_key_env: "LINEAR_API_KEY",
      states: NAMES,
    },
  });
});

test("init creates only the missing states when the rest exists", async () => {
  const s = stub({
    teams: [{ id: "t", name: "Team", key: "TEA" }],
    projects: [{ id: "p", name: "Proj" }],
    states: [
      { id: "a", name: "In Progress" },
      { id: "b", name: "Done" },
    ],
  });
  const w = setup(s);
  expect(await w.go()).toBe(0);
  expect(s.creates.map((c) => c.split(":")[1])).toEqual([
    "Backlog",
    "Todo",
    "Ready",
    "In Review",
    "Canceled",
  ]);
  expect(s.teams).toHaveLength(1);
  expect(s.projects).toHaveLength(1);
  expect(w.conn()?.main?.states).toEqual(NAMES);
});

test("a rerun after a failed project create finds the team and writes the block", async () => {
  const s = stub({ failOn: "project" });
  const w = setup(s);
  expect(await w.go()).toBe(1);
  expect(w.conn()).toBeNull();
  s.failOn = null;
  expect(await w.go()).toBe(0);
  expect([s.teams.length, s.projects.length, s.states.length]).toEqual([1, 1, 7]);
  expect(w.conn()).not.toBeNull();
});

test("an auth error or a failed third state create stops init without a block", async () => {
  const a = stub({ failOn: "auth" });
  const wa = setup(a);
  expect(await wa.go()).toBe(1);
  expect(wa.log.err).toContain("boom auth");
  expect(wa.conn()).toBeNull();

  const s = stub({ failOn: "state", failAt: 6 });
  const w = setup(s);
  expect(await w.go()).toBe(1);
  expect(w.log.err).toContain("boom state");
  expect(s.states).toHaveLength(2);
  expect(w.conn()).toBeNull();
});

test("two teams with one name stop init and the error names both", async () => {
  const s = stub({
    teams: [
      { id: "t1", name: "Team", key: "TE1" },
      { id: "t2", name: "Team", key: "TE2" },
    ],
  });
  const w = setup(s);
  expect(await w.go()).toBe(1);
  expect(w.log.err).toContain("t1");
  expect(w.log.err).toContain("t2");
  expect(s.creates).toEqual([]);
});

test("an existing connection keeps its names and only missing states are filled", async () => {
  const s = stub({ teams: [{ id: "t", name: "Mine", key: "MIN" }] });
  const w = setup(s, {
    connections: {
      c: {
        kind: "linear",
        workspace: "old",
        team: "MIN",
        api_key_env: "LINEAR_API_KEY",
        states: { ready: "Go", in_progress: "P", in_review: "V", done: "D" },
      },
    },
  });
  expect(await w.go()).toBe(0);
  const c = w.conn()?.c;
  expect(c?.workspace).toBe("old");
  expect(c?.states).toEqual({ ...NAMES, ready: "Go", in_progress: "P", in_review: "V", done: "D" });
});
