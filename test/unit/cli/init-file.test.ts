import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps, InitRunner } from "../../../src/cli/deps.ts";
import { initCommand } from "../../../src/cli/init.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { trackerByKind } from "../../../src/trackers/file.ts";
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

function setup(answers: string[], config: object = {}, seed = true) {
  const root = tempDir();
  acceptBypassMode(root);
  const dir = join(root, ".devd");
  mkdirSync(dir, { recursive: true });
  const cfg = join(dir, "config.json");
  writeFileSync(
    cfg,
    `${JSON.stringify({ ...(seed ? { claude_model: "claude-sonnet-5-5" } : {}), ...config }, null, 2)}\n`,
  );
  const asked: string[] = [];
  const queue = [...answers];
  const clock = new FakeClock(1_000);
  const base = depsFor(
    { home: root, clock, env: { PATH: "/opt/bin:/usr/bin" } },
    () => {},
    () => {},
  );
  const deps: CliDeps = {
    ...base,
    ...schedulerDeps(),
    initRunner: RUNNER("/r/acme/widgets"),
    initKeyIo: {
      prompt: async () => {
        throw new Error("a key was asked");
      },
      read: async () => null,
    },
    initLinearIo: {
      ask: async (q) => {
        asked.push(q);
        return queue.shift() ?? "";
      },
      api: () => {
        throw new Error("no Linear call");
      },
    },
    tracker: trackerByKind(() => {
      throw new Error("no Linear tracker");
    }, clock),
  };
  const read = (name: string) => {
    // A missing file is a failed expectation, not a thrown error.
    expect(existsSync(join(dir, name))).toBe(true);
    return JSON.parse(readFileSync(join(dir, name), "utf8"));
  };
  return {
    go: () => initCommand([], deps),
    dir,
    cfg,
    asked,
    read,
    text: () => readFileSync(cfg, "utf8"),
  };
}

const NAMES = ["Backlog", "Todo", "Ready", "In Progress", "In Review", "Done", "Canceled"];

test("file, App, no milestone, APP: the project is the scope and no key is asked", async () => {
  const w = setup(["file", "App", "", "APP"]);
  expect(await w.go()).toBe(0);
  expect(existsSync(join(w.dir, "poll.env"))).toBe(false);
  const tracker = w.read("tracker.json");
  expect(tracker.states.map((s: { name: string }) => s.name)).toEqual(NAMES);
  expect(tracker.cards).toHaveLength(1);
  expect(tracker.cards[0].state).toBe("Canceled");
  const loaded = loadConfig(w.cfg);
  if (!loaded.ok) throw new Error("config does not load");
  expect(loaded.value.connections?.main).toMatchObject({
    kind: "file",
    file: join(w.dir, "tracker.json"),
  });
  const project = Object.values(loaded.value.projects ?? {})[0];
  expect(project?.teams).toEqual(["APP"]);
  const app = tracker.projects.find((p: { name: string }) => p.name === "App");
  expect(project?.owns).toEqual({ projects: [app.id] });
});

test("a milestone is the only owned id and holds the test issue", async () => {
  const w = setup(["file", "App", "M1", "APP"]);
  expect(await w.go()).toBe(0);
  const tracker = w.read("tracker.json");
  const m1 = Object.values<{ id: string; name: string }[]>(tracker.milestones).flat()[0];
  const project = Object.values<Record<string, unknown>>(w.read("config.json").projects)[0];
  expect(project?.owns).toEqual({ milestones: [m1?.id] });
  expect(project?.current_milestone).toBe("M1");
  expect(tracker.cards).toHaveLength(1);
  expect(tracker.cards[0].milestone).toBe("M1");
});

test("an existing tracker file is kept, completed and numbered above its issues", async () => {
  const root = tempDir();
  const cards = [
    { id: "X-5", title: "a", state: "Todo", description: "d" },
    { id: "X-7", title: "b", state: "Done", description: "d" },
    { id: "X-9", title: "c", state: "Todo" },
  ];
  const existing = {
    id_prefix: "X",
    next_number: 7,
    states: [
      { id: "s1", name: "Todo" },
      { id: "s2", name: "Done" },
    ],
    projects: [{ id: "p-other", name: "Other" }],
    milestones: { "p-other": [{ id: "m-o", name: "MO", sortOrder: 1 }] },
    cards,
  };
  const file = join(root, "tracker.json");
  writeFileSync(file, JSON.stringify(existing));
  const w = setup(["App", "M1"], {
    connections: { main: { kind: "file", file } },
  });
  expect(await w.go()).toBe(0);
  expect(w.asked.some((q) => q.includes("prefix") || q.includes("Tracker"))).toBe(false);
  const tracker = JSON.parse(readFileSync(file, "utf8"));
  expect(tracker.states.map((s: { name: string }) => s.name)).toEqual(
    expect.arrayContaining(NAMES),
  );
  expect(tracker.projects.map((p: { name: string }) => p.name)).toEqual(["Other", "App"]);
  expect(tracker.milestones["p-other"]).toHaveLength(1);
  expect(
    tracker.cards
      .slice(0, 3)
      .map((c: { id: string; title: string; state: string }) => [c.id, c.title, c.state]),
  ).toEqual(cards.map((c) => [c.id, c.title, c.state]));
  expect(tracker.cards).toHaveLength(4);
  expect(tracker.cards[3].id).toBe("X-10");
});

test("a bad prefix, a bad tracker or a missing file kind writes nothing", async () => {
  for (const answers of [["file", "App", "", "app"], ["file", "App", "", "A-B"], ["jira"]]) {
    const w = setup(answers);
    const before = w.text();
    expect(await w.go()).toBe(1);
    expect(existsSync(join(w.dir, "tracker.json"))).toBe(false);
    expect(w.text()).toBe(before);
  }
});

test("a second run and a worker config do not ask which tracker", async () => {
  const w = setup(["file", "App", "", "APP"]);
  expect(await w.go()).toBe(0);
  expect(w.asked[0] ?? "").toContain("Tracker");
  const again = w.asked.length;
  expect(await w.go()).toBe(0);
  expect(w.asked.slice(again).some((q) => q.includes("Tracker"))).toBe(false);
  const hq = setup([], { hq: { host: "h" } });
  await hq.go();
  expect(hq.asked.some((q) => q.includes("Tracker"))).toBe(false);
});

test("a refused answer leaves config.json as a first-time user had it", async () => {
  const w = setup(["jira"], {}, false);
  const before = w.text();
  expect(await w.go()).toBe(1);
  expect(w.text()).toBe(before);
});
