import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type Config, loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

function bunRepo() {
  const root = tempDir();
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  writeFileSync(join(root, "bun.lock"), "");
  mkdirSync(join(root, ".git"));
  return root;
}
const homeCfg = (home: string) => join(home, ".devd", "config.json");
const readHome = (home: string) => JSON.parse(readFileSync(homeCfg(home), "utf8"));

async function add(root: string, home: string, args: string[], gateOk = true) {
  const out: string[] = [];
  const errs: string[] = [];
  const deps = {
    ...depsFor(
      { home, clock: new FakeClock() },
      (t) => out.push(t),
      (t) => errs.push(t),
    ),
    cwd: root,
    repoAdd: {
      isTTY: () => false,
      gate: async (_r: string, c: { test_report?: string | undefined }) => {
        mkdirSync(join(root, ".devd"), { recursive: true });
        writeFileSync(join(root, c.test_report ?? ""), "<testsuites/>");
        return gateOk ? { ok: true, detail: "" } : { ok: false, detail: "red" };
      },
    },
  };
  const mod = await import("../../../src/cli/repo-add.ts").catch(() => null);
  expect(mod?.repoCommand).toBeDefined();
  const code = await mod?.repoCommand(
    ["add", root, "--default-branch", "main", "--overwrite", ...args],
    deps,
  );
  return { code: code ?? -1, out: out.join(""), err: errs.join("") };
}

describe("devd repo add activation", () => {
  test("a passing gate with --project adds the project and turns on auto_spawn", async () => {
    const root = bunRepo();
    const home = tempDir();
    const r = await add(root, home, ["--project", "p"]);
    expect(r.code).toBe(0);
    const cfg = readHome(home);
    expect(cfg.projects.p.repo).toBe(root);
    expect(cfg.tick.auto_spawn).toBe(true);
  });

  test("without --project nothing is added and the next step is printed", async () => {
    const root = bunRepo();
    const home = tempDir();
    const r = await add(root, home, []);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`next: devd repo add ${root} --project <name>\n`);
    expect(existsSync(homeCfg(home))).toBe(false);
  });

  test("a failing gate adds nothing and exits non-zero", async () => {
    const root = bunRepo();
    const home = tempDir();
    const r = await add(root, home, ["--project", "p"], false);
    expect(r.code).not.toBe(0);
    expect(existsSync(homeCfg(home))).toBe(false);
  });

  test("a second run keeps the project once and the hand-set values", async () => {
    const root = bunRepo();
    const home = tempDir();
    await add(root, home, ["--project", "p"]);
    expect(existsSync(homeCfg(home))).toBe(true);
    const cfg = readHome(home);
    cfg.projects.p.tick = { auto_spawn: false };
    cfg.tick.auto_spawn = false;
    writeFileSync(homeCfg(home), JSON.stringify(cfg));
    const r = await add(root, home, ["--project", "p"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("has no tracker connection");
    const after = readHome(home);
    expect(Object.keys(after.projects)).toEqual(["p"]);
    expect(after.projects.p.tick.auto_spawn).toBe(false);
    expect(after.tick.auto_spawn).toBe(false);
  });

  test("an empty or unknown project value exits non-zero and writes nothing", async () => {
    for (const bad of ["", "a b", "-x", "p/q"]) {
      const root = bunRepo();
      const home = tempDir();
      const r = await add(root, home, ["--project", bad]);
      expect(r.code).not.toBe(0);
      expect(existsSync(homeCfg(home))).toBe(false);
      expect(existsSync(join(root, ".devd", "config.json"))).toBe(false);
    }
  });
});

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** One tick spawn step against the written config, with a tracker holding one ready card. */
async function spawnedWith(written: Config): Promise<string[]> {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: { slots: 1, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
  };
  const config: Config = {
    ...written,
    linear: { key_file: keyFile },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { ...written.projects?.p, repo: "/r", connection: "c" } },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  const spawned: string[] = [];
  addLiveTl(store, ["p"], clock.now(), runner);
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async (argv: readonly string[]) => {
        spawned.push(String(argv[3]));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  fake.put("B-1", "Todo", "ready");
  store.addSpecReview({
    card_id: "B-1",
    round: 1,
    verdict: "PASS",
    reply: "",
    draft_sha256: "x",
    draft: null,
  });
  seedSpecState(store, "B-1", "PASS");
  await produceRules("p", ctx);
  return spawned;
}

describe("devd tick spawn after repo add", () => {
  test("the written config picks the ready card; a global false picks none", async () => {
    const root = bunRepo();
    const home = tempDir();
    await add(root, home, ["--project", "p"]);
    const first = loadConfig(homeCfg(home));
    if (!first.ok) throw new Error("config");
    expect(await spawnedWith(first.value)).toEqual(["B-1"]);

    const cfg = readHome(home);
    cfg.tick.auto_spawn = false;
    writeFileSync(homeCfg(home), JSON.stringify(cfg));
    await add(root, home, ["--project", "p"]);
    const second = loadConfig(homeCfg(home));
    if (!second.ok) throw new Error("config");
    expect(await spawnedWith(second.value)).toEqual([]);
  });
});
