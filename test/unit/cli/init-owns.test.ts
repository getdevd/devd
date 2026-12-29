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
  /** The owns of the project on disk at the moment each test card is created. */
  const onDisk: unknown[] = [];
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
        if (prop === "createCard")
          onDisk.push(JSON.parse(readFileSync(cfg, "utf8")).projects?.Proj?.owns);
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
  return { go, log, fake, keys, onDisk, config: config_ };
}

const CONN = {
  kind: "linear",
  workspace: "ws",
  team: "Team",
  api_key_env: "LINEAR_API_KEY",
  states: NAMES,
};
const BASE = { connections: { main: CONN } };

test("init writes owns.projects with the project id before the test card, and prints the scope", async () => {
  const w = setup(BASE);
  expect(await w.go()).toBe(0);
  expect(w.config().projects.Proj.owns).toEqual({ projects: ["p"] });
  expect(w.log.out).toContain('scope: project "Proj"');
  expect(w.onDisk).toEqual([{ projects: ["p"] }]);
  // The test card was created inside the scope, then moved.
  expect(w.keys.map((k) => k.op)).toEqual(["createCard", "setState"]);
  expect([...w.fake.cards.values()].map((c) => c.state.name)).toEqual(["Canceled"]);
});
