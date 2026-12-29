import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps, InitLinearApi, InitRunner } from "../../../src/cli/deps.ts";
import { initCommand } from "../../../src/cli/init.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { acceptBypassMode, schedulerDeps } from "../../helpers/init-scheduler.ts";
import { tempDir } from "../../helpers/tmp.ts";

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
const TERMINAL_LINE = "run this in your own terminal: devd init";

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

type Opts = { tty: boolean; answers?: string[]; goodKey?: string; config?: object; poll?: string };

function setup(o: Opts) {
  const root = tempDir();
  acceptBypassMode(root);
  const dir = join(root, ".devd");
  mkdirSync(dir, { recursive: true });
  if (o.config !== undefined) writeFileSync(join(dir, "config.json"), JSON.stringify(o.config));
  if (o.poll !== undefined) writeFileSync(join(dir, "poll.env"), o.poll);
  const log: { asked: string[]; keyPrompts: number; workspaceReads: string[]; out: string } = {
    asked: [],
    keyPrompts: 0,
    workspaceReads: [],
    out: "",
  };
  const queue = [...(o.answers ?? [])];
  const api = (key: string): InitLinearApi => ({
    workspace: async () => {
      log.workspaceReads.push(key);
      if (key !== o.goodKey) throw new Error("bad key");
      return "acme";
    },
    teams: async () => [{ id: "t1", name: "Acme", key: "ACM" }],
    createTeam: async () => ({ id: "t1", name: "Acme", key: "ACM" }),
    projects: async () => [{ id: "p1", name: "Widgets" }],
    createProject: async () => ({ id: "p1", name: "Widgets" }),
    milestones: async () => [],
    states: async () => STATE_NAMES.map((name) => ({ id: name, name })),
    createState: async (_t, name) => ({ id: name, name }),
  });
  const base = depsFor(
    { home: root, clock: new FakeClock(1_000), env: { PATH: "/opt/bin:/usr/bin" } },
    (t) => (log.out += t),
    (t) => (log.out += t),
  );
  const deps: CliDeps = {
    ...base,
    ...schedulerDeps(),
    initRunner: RUNNER,
    tracker: () => new FakeTracker(STATES),
    initKeyIo: {
      isTTY: () => o.tty,
      prompt: async () => {
        log.keyPrompts += 1;
        return "typed";
      },
      read: async () => "bad key",
    },
    initLinearIo: {
      ask: async (q) => {
        log.asked.push(q);
        return queue.shift() ?? "";
      },
      api,
    },
  };
  return { root, dir, log, go: () => initCommand([], deps) };
}

const count = (text: string, part: string) => text.split(part).length - 1;

test("empty home, no terminal: nothing is asked, no poll.env, the line once, exit 13", async () => {
  const w = setup({ tty: false });
  expect(await w.go()).toBe(13);
  expect(w.log.asked).toEqual([]);
  expect(w.log.keyPrompts).toBe(0);
  expect(existsSync(join(w.dir, "poll.env"))).toBe(false);
  expect(count(w.log.out, TERMINAL_LINE)).toBe(1);
});

test("empty home with a terminal: the key is asked once after the tracker question", async () => {
  const w = setup({ tty: true, goodKey: "k1", answers: ["", "k1", "Acme", "Widgets", ""] });
  const code = await w.go();
  expect(code).toBe(0);
  expect(w.log.asked[0]).toContain("Tracker");
  expect(w.log.asked.filter((q) => q.includes("API key"))).toHaveLength(1);
  expect(w.log.asked.findIndex((q) => q.includes("API key"))).toBe(1);
  expect(w.log.workspaceReads).toEqual(["k1"]);
  const poll = join(w.dir, "poll.env");
  expect(readFileSync(poll, "utf8")).toBe("LINEAR_API_KEY=k1\n");
  expect(statSync(poll).mode & 0o777).toBe(0o600);
  const config = JSON.parse(readFileSync(join(w.dir, "config.json"), "utf8"));
  expect(config.connections.main.kind).toBe("linear");
  expect(config.connections.main.team).toBe("ACM");
  expect(w.log.out).not.toContain(TERMINAL_LINE);
});

test("a key whose read fails is not written and init fails", async () => {
  const w = setup({ tty: true, goodKey: "k1", answers: ["", "wrong"] });
  expect(await w.go()).toBe(1);
  expect(w.log.workspaceReads).toEqual(["wrong"]);
  expect(w.log.out).toContain("bad key");
  expect(existsSync(join(w.dir, "poll.env"))).toBe(false);
  expect(
    existsSync(join(w.dir, "config.json")) ? readFileSync(join(w.dir, "config.json"), "utf8") : "",
  ).not.toContain("connections");
});

test("a config with a connection and a bad key, with no terminal, gives no prompt and exit 13", async () => {
  const config = {
    connections: {
      main: {
        kind: "linear",
        workspace: "w",
        team: "T",
        api_key_env: "LINEAR_KEY",
        states: { ready: "R", in_progress: "P", in_review: "V", done: "D" },
      },
    },
  };
  const w = setup({ tty: false, config, poll: "LINEAR_KEY=old\n" });
  expect(await w.go()).toBe(13);
  expect(w.log.keyPrompts).toBe(0);
  expect(w.log.asked).toEqual([]);
  expect(count(w.log.out, TERMINAL_LINE)).toBe(1);
  expect(readFileSync(join(w.dir, "poll.env"), "utf8")).toBe("LINEAR_KEY=old\n");
});

test("the file tracker at a terminal asks for no key", async () => {
  const w = setup({ tty: true, answers: ["file", "", "Widgets"] });
  expect(await w.go()).not.toBe(13);
  expect(w.log.asked.some((q) => q.includes("API key"))).toBe(false);
  expect(w.log.keyPrompts).toBe(0);
  expect(existsSync(join(w.dir, "poll.env"))).toBe(false);
});
