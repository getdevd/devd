import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { roomyWorker } from "../../helpers/roomy-worker.ts";
import { passSpec } from "../../helpers/spec-pass.ts";
import {
  acts,
  none,
  type Repo,
  recorded,
  tickSpawnRepo,
  world,
} from "../../helpers/tick-spawn-world.ts";

describe("devd tick starts Engineers through devd spawn", () => {
  test("with only hq to run them, no Engineer is started and nothing is recorded", async () => {
    const t = await tickSpawnRepo();
    const path = join(t.repo.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...config, machines: { hq: { slots: 4 } } }));
    const r = recorded(t);
    expect(await r.tick()).toBe(0);
    expect(r.called).toEqual([]);
    expect(t.runner.specs).toEqual([]);
    expect(t.tracker.calls.filter((c) => c.op === "setState")).toEqual([]);
    expect(acts(t)).toEqual([]);
  });

  /** Gives the repo a worker machine, so `devd tick` has room for a Ready card. */
  function withWorker(t: Repo, tick?: Record<string, unknown>) {
    const path = join(t.repo.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    const w1 = {
      slots: 1,
      ssh: { host: "w1.net", user: "dev", key: "/keys/id" },
      repos: { p1: ["/w1/p1"] },
    };
    writeFileSync(
      path,
      JSON.stringify({ ...config, machines: { hq: { slots: 4 }, w1 }, ...(tick ? { tick } : {}) }),
    );
  }

  async function seamTick(t: Repo) {
    const asked: (readonly string[])[] = [];
    const { deps } = t.depsOf();
    const code = await main(["tick"], {
      ...deps,
      tick: {
        seams: {
          worker: roomyWorker,
          spawn: async (argv) => {
            asked.push(argv);
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      },
    });
    return { code, asked };
  }

  test("with tick.auto_spawn unset or false, a Ready card starts no Engineer and records no spawn act", async () => {
    for (const tick of [undefined, { auto_spawn: false }]) {
      const t = await tickSpawnRepo();
      withWorker(t, tick);
      const r = await seamTick(t);
      expect(r.code).toBe(0);
      expect(r.asked).toEqual([]);
      expect(acts(t).filter((a) => a.action === "spawn")).toEqual([]);
    }
  });

  test("with tick.auto_spawn true and no TL, no nested spawn is attempted", async () => {
    const t = await tickSpawnRepo();
    withWorker(t, { auto_spawn: true });
    for (const card of ["A-1", "A-2"]) t.db((s) => passSpec(s, card));
    const r = recorded(t);
    expect(await r.tick()).toBe(0);
    expect(r.called).toEqual([]);
    expect(t.runner.specs).toEqual([]);
    expect(t.db((s) => s.listSessions())).toEqual([]);
    expect(t.tracker.calls.filter((c) => c.op === "setState")).toEqual([]);
    expect(acts(t).some((a) => a.action === "spawn")).toBe(false);
  });
});

describe("automatic spawn policy through CLI and fake worker", () => {
  test("unset and false global block both projects, including a project override true", async () => {
    const t = await world();
    t.remoteTl("p1");
    t.remoteTl("p2");
    await none(t);
    expect((await t.set("--project", "p1", "tick.auto_spawn", "true")).code).toBe(0);
    await none(t);
    expect((await t.set("tick.auto_spawn", "false")).code).toBe(0);
    await none(t);
  });

  test("project false blocks only that project; a positive TL permits a real fake-worker start", async () => {
    const t = await world();
    t.remoteTl("p1");
    t.remoteTl("p2");
    expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
    expect((await t.set("--project", "p1", "tick.auto_spawn", "false")).code).toBe(0);
    expect(JSON.parse(readFileSync(t.path, "utf8")).projects.p2.tick).toBeUndefined();
    const result = await t.tick();
    expect(result.code).toBe(0);
    expect(t.spawnArgs).toEqual([
      ["spawn", "engineer", "--card", "B-1", "--project", "p2", "--no-hq"],
    ]);
    expect(t.starts).toEqual(["B-1"]);
    expect(t.observations.map((r) => r.cmd)).toEqual(["systemctl", "tmux", "systemctl", "tmux"]);
    expect(t.reservations).toEqual(["B-1"]);
    expect(t.w.fake.specs.map((s) => s.target)).toEqual([
      { role: "engineer", card: LinearId.parse("B-1") },
    ]);
    expect(t.h.runner.specs).toEqual([]);
    expect(
      t
        .rows()
        .filter((r) => r.role === "engineer")
        .map((r) => [r.role, r.project, r.card_id, r.machine]),
    ).toEqual([["engineer", "p2", "B-1", "w1"]]);
    expect(t.acts().map((e) => e.data.key)).toEqual(["spawn:B-1"]);
    expect(t.mutations()).toHaveLength(1);
    expect(t.mutations()[0]).toMatchObject({ op: "setState", id: "B-1" });
    expect((await t.set("--project", "p1", "tick.auto_spawn", "true")).code).toBe(0);
    expect(JSON.parse(readFileSync(t.path, "utf8")).projects.p1.tick.auto_spawn).toBe(true);
  });
  test("the tick's own spawn reaches the worker with the runner, model and provider of the card default", async () => {
    const t = await world();
    t.remoteTl("p1");
    t.remoteTl("p2");
    const home = join(t.h.repo.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(home, "utf8"));
    writeFileSync(
      home,
      JSON.stringify({
        ...config,
        claude_model: "sonnet",
        model_registry: [
          { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
          { alias: "cx", provider: "openai", model: "gpt-6", runner: "codex" },
        ],
        models: { engineer: { default: "cx" } },
        engineer_runners: { codex: { home: join(t.h.repo.home, "codex") } },
        machines: { w1: { ...config.machines.w1, engineer_runners: ["codex"] } },
      }),
    );
    const worker = join(t.w.home, ".devd", "config.json");
    writeFileSync(
      worker,
      JSON.stringify({
        ...JSON.parse(readFileSync(worker, "utf8")),
        engineer_runners: { codex: { home: join(t.w.home, "codex") } },
      }),
    );
    t.codexLoggedIn();
    expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
    await t.tick();
    expect(t.spawnArgs[0]).toEqual([
      "spawn",
      "engineer",
      "--card",
      "A-1",
      "--project",
      "p1",
      "--no-hq",
    ]);
    expect(t.requests[0]).toMatchObject({
      card: "A-1",
      model: "gpt-6",
      launch: { runner: "codex", provider: "openai" },
    });
  });

  test("project p2 false blocks p2 while enabled p1 can start", async () => {
    const t = await world();
    t.remoteTl("p1");
    t.remoteTl("p2");
    expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
    expect((await t.set("--project", "p2", "tick.auto_spawn", "false")).code).toBe(0);
    expect((await t.tick()).code).toBe(0);
    expect(t.spawnArgs).toEqual([
      ["spawn", "engineer", "--card", "A-1", "--project", "p1", "--no-hq"],
    ]);
    expect(t.starts).toEqual(["A-1"]);
    expect(t.reservations).toEqual(t.starts);
    expect(
      t
        .rows()
        .filter((r) => r.role === "engineer")
        .map((r) => r.project),
    ).toEqual(["p1"]);
    expect(t.acts().map((e) => e.data.key)).toEqual(["spawn:A-1"]);
    expect(t.mutations().map((c) => c.id)).toEqual(["A-1"]);
    expect(t.h.runner.specs).toEqual([]);
    expect(t.w.fake.specs.every((s) => s.target.role === "engineer")).toBe(true);
  });
  test("CLI rejects invalid requests without writes and keeps fields, backups and no-op semantics", async () => {
    const t = await world();
    const dir = join(t.h.repo.home, ".devd");
    const snapshot = () => ({
      config: readFileSync(t.path, "utf8"),
      backups: readdirSync(dir).filter((f) => f.startsWith("config.json.bak-")),
      messages: t.h.db((s) => s.messagesOf(["owner"])),
    });
    const before = snapshot();
    for (const args of [
      ["--project", "missing", "tick.auto_spawn", "false"],
      ["tick.auto_spawn", "null"],
      ["tick.auto_spawn", '"false"'],
      ["--project", "p1", "tick.auto_spawn", "42"],
    ]) {
      expect((await t.set(...args)).code).not.toBe(0);
      expect(snapshot()).toEqual(before);
    }
    expect((await t.run(["config", "set", "tick.auto_spawn", "true"], "engineer")).code).not.toBe(
      0,
    );
    expect(snapshot()).toEqual(before);
    const raw = JSON.parse(before.config);
    writeFileSync(
      t.path,
      JSON.stringify({ ...raw, hq: { host: "fake", user: "fake", key: "/fake" } }),
    );
    const worker = snapshot();
    expect((await t.set("tick.auto_spawn", "true")).code).not.toBe(0);
    expect(snapshot()).toEqual(worker);
    writeFileSync(t.path, before.config);
    expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
    const changed = snapshot();
    expect(changed.backups).toHaveLength(1);
    expect(readFileSync(join(dir, changed.backups[0] ?? ""), "utf8")).toBe(before.config);
    expect(JSON.parse(changed.config).projects).toEqual(raw.projects);
    expect((await t.set("tick.auto_spawn", "true")).out).toContain("unchanged");
    expect(snapshot()).toEqual(changed);
    expect((await t.set("--project", "p1", "tick.auto_spawn", "false")).code).toBe(0);
    expect((await t.set("--project", "p1", "tick.auto_spawn", "true")).code).toBe(0);
    expect(JSON.parse(readFileSync(t.path, "utf8")).projects.p2.tick).toBeUndefined();
  });
});

describe("tick admission keeps selection and project isolation", () => {
  test("a failed local TL does not block a live remote TL in the same pass", async () => {
    const t = await world();
    t.liveTl("p1");
    Object.assign(t.h.runner, { probeLive: async () => ok(false) });
    t.remoteTl("p2");
    expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
    expect((await t.tick()).code).toBe(0);
    expect(t.starts).toEqual(["B-1"]);
    expect(t.reservations).toEqual(["B-1"]);
    expect(t.acts().map((e) => e.data.key)).toEqual(["spawn:B-1"]);
    expect(t.mutations().map((c) => c.id)).toEqual(["B-1"]);
    expect(t.h.runner.specs).toEqual([]);
    expect(t.w.fake.specs.every((s) => s.target.role === "engineer")).toBe(true);
  });
  test("a blocked pin is skipped and consecutive passes start the eligible pins in order", async () => {
    const t = await world();
    t.remoteTl("p1");
    t.h.tracker.put(
      "A-3",
      "Todo",
      "Blocked first pin",
      "## Acceptance criteria\nC1 | kind: pre-merge | assert: Works.",
      {
        blockedByCards: ["A-99"],
      },
    );
    t.h.db((store) => {
      passSpec(store, "A-3");
      store.replacePins("p1", ["A-3", "A-2", "A-1"]);
    });
    expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
    expect((await t.tick()).code).toBe(0);
    expect(t.starts).toEqual(["A-2"]);
    // This fixture has one clone: finish its first fake Engineer before filling it again.
    const first = t.rows().find((row) => row.card_id === "A-2");
    if (!first) throw new Error("missing first Engineer");
    t.h.db((store) => store.recordSessionExit(first.session_id, "stop"));
    t.w.inStore((store) => store.recordSessionExit(first.session_id, "stop"));
    t.w.fake.statusOf.set(first.session_id, ok("stopped"));
    expect((await t.tick()).code).toBe(0);
    expect(t.starts).toEqual(["A-2", "A-1"]);
    expect(t.reservations).toEqual(t.starts);
    expect(t.spawnArgs.every((argv) => argv.includes("--no-hq"))).toBe(true);
    expect(t.acts().map((e) => e.data.key)).toEqual(["spawn:A-2", "spawn:A-1"]);
    expect(t.h.runner.specs).toEqual([]);
    expect(t.w.fake.specs.map((s) => s.target)).toEqual([
      { role: "engineer", card: LinearId.parse("A-2") },
      { role: "engineer", card: LinearId.parse("A-1") },
    ]);
  });
});
