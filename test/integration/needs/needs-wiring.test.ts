import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig, RepoConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { prepareWorktree } from "../../../src/sessions/setup.ts";
import { needsNotReady, requestEmDigest } from "../../../src/tick/em-digest.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import type { Ctx } from "../../../src/verify/verify.ts";
import { repoCommand } from "../../../src/verify/verify.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A repo folder `repo` with a card worktree under it, and a store in the home. */
function rig() {
  const home = tempDir("needs-home-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K1",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p1: { repo: "/r/o/one", connection: "one" } },
    }),
  );
  const repo = join(tempDir("needs-repo-"), "repo");
  const worktree = join(repo, ".devd", "worktrees", "A-1");
  mkdirSync(worktree, { recursive: true });
  const dbPath = join(home, ".devd", "devd.db");
  async function cli(
    argv: readonly string[],
    cwd: string,
    env: Record<string, string> = {},
    overrides: Partial<CliDeps> = {},
  ) {
    let out = "";
    let err = "";
    const { factory } = fakeFactory({ one: new FakeTracker([]) });
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, K1: "k1", ...env },
      cwd,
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
    return { code: await main(argv, { ...deps, ...overrides }), out, err };
  }
  const store = () => {
    const s = Store.open(dbPath, new FakeClock(2_000));
    if (!s.ok) throw new Error(s.error.kind);
    expect(typeof s.value.addNeed).toBe("function");
    return s.value;
  };
  return { cli, store, worktree, repo, home };
}

const RECIPE = [
  "--level",
  "repo",
  "--install",
  "echo install >> order.log; touch ready",
  "--check",
  "echo check >> order.log; test -f ready",
];

test("devd needs add stores the repo recipe and refuses a machine install", async () => {
  const t = rig();
  const added = await t.cli(["needs", "add", "probe", ...RECIPE], t.worktree);
  expect(added.code).toBe(0);
  const s = t.store();
  expect(s.listNeeds("repo")).toMatchObject([{ name: "probe", status: "missing" }]);
  s.close();
  const refused = await t.cli(
    ["needs", "add", "pkg", "--level", "repo", "--install", "apt-get install x", "--check", "true"],
    t.worktree,
  );
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("machine");
  const ok = await t.cli(
    ["needs", "add", "py", "--level", "repo", "--install", "uv sync", "--check", "true"],
    t.worktree,
  );
  expect(ok.code).toBe(0);
});

function verifyCtx(root: string, store: Store): Ctx {
  const clock = new FakeClock(1_000);
  return {
    deps: {
      clock,
      logger: new MemoryLogger(clock),
      env: {},
      store,
      lockDir: root,
      notice: () => {},
    },
    root,
    config: RepoConfig.parse({
      lint: ["sh", "-c", "echo criterion >> order.log"],
      test: ["true"],
      test_report: ".devd/junit.xml",
    }),
  };
}

const orderOf = (dir: string) => readFileSync(join(dir, "order.log"), "utf8").trim().split("\n");

test("verify reads the recipe from the store and runs check, install, check, criterion", async () => {
  const t = rig();
  const store = t.store();
  store.addNeed("repo", "probe", RECIPE[3] ?? "", RECIPE[5] ?? "");
  const failed = await repoCommand(verifyCtx(t.worktree, store), "lint");
  expect(failed).toBeNull();
  expect(orderOf(t.worktree)).toEqual(["check", "install", "check", "criterion"]);
  // The need is met now: the next run installs nothing.
  const again = await repoCommand(verifyCtx(t.worktree, store), "lint");
  expect(again).toBeNull();
  expect(orderOf(t.worktree).slice(4)).toEqual(["check", "criterion"]);
  store.close();
});

test("verify blocks the criterion and names a need whose check always fails", async () => {
  const t = rig();
  const store = t.store();
  store.addNeed("repo", "probe", "echo install >> order.log", "echo check >> order.log; false");
  const res = await repoCommand(verifyCtx(t.worktree, store), "lint");
  expect(res).toMatchObject({ kind: "lint-failed" });
  expect(JSON.stringify(res)).toContain("probe");
  const lines = orderOf(t.worktree);
  expect(lines).not.toContain("criterion");
  const installs = lines.filter((l) => l === "install").length;
  expect(installs).toBeGreaterThanOrEqual(1);
  expect(installs).toBeLessThanOrEqual(2);
  expect(store.listNeeds("repo")[0]?.status).toBe("missing");
  store.close();
});

test("setup and pmv install a worktree through the same check, install, check order", async () => {
  const t = rig();
  const store = t.store();
  store.addNeed("repo", "probe", RECIPE[3] ?? "", RECIPE[5] ?? "");
  const clock = new FakeClock(1_000);
  // pmv and setup both go through prepareWorktree, naming the repo.
  const deps = { clock, logger: new MemoryLogger(clock), needs: { store } };
  const done = await prepareWorktree(t.worktree, deps, t.repo);
  expect(done.ok).toBe(true);
  expect(orderOf(t.worktree)).toEqual(["check", "install", "check"]);
  rmOrder(t.worktree);
  const passing = await prepareWorktree(t.worktree, deps, t.repo);
  expect(passing.ok).toBe(true);
  expect(orderOf(t.worktree)).toEqual(["check"]);
  // A card names its tools: setup runs only the recipes it names.
  store.addNeed("repo", "other", "echo other-install >> order.log", "false");
  rmOrder(t.worktree);
  const named = await prepareWorktree(
    t.worktree,
    { ...deps, needs: { store, names: ["probe"] } },
    t.repo,
  );
  expect(named.ok).toBe(true);
  expect(orderOf(t.worktree)).toEqual(["check"]);
  store.close();
});

function rmOrder(dir: string) {
  writeFileSync(join(dir, "order.log"), "");
}

test("setup fails and names the need when its check still fails", async () => {
  const t = rig();
  const store = t.store();
  store.addNeed("repo", "probe", "true", "false");
  const clock = new FakeClock(1_000);
  const done = await prepareWorktree(
    t.worktree,
    { clock, logger: new MemoryLogger(clock), needs: { store } },
    t.repo,
  );
  expect(done.ok).toBe(false);
  expect(done.ok ? "" : done.error).toContain("probe");
  store.close();
});

test("the tick reads the stored status and runs no check and no install", () => {
  const t = rig();
  const store = t.store();
  store.addNeed(
    "repo",
    "probe",
    `touch ${join(t.worktree, "install-ran")}`,
    `touch ${join(t.worktree, "check-ran")}`,
  );
  store.setNeedStatus("repo", "probe", "installing");
  const em: Parameters<Store["insertSession"]>[0] = {
    session_id: "em1",
    name: "em",
    role: "em",
    card_id: null,
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: 1,
  };
  const config = loadConfig(join(t.home, ".devd", "config.json"));
  if (!config.ok) throw new Error("config");
  store.insertSession(em);
  const sent = requestEmDigest(store, config.value, 10_000_000_000);
  expect(sent).not.toBeNull();
  expect(store.messagesOf(["em"]).at(-1)?.text).toContain(
    "Stuck: need not ready: repo/probe installing (waits on EM).",
  );
  expect(existsSync(join(t.worktree, "install-ran"))).toBe(false);
  expect(existsSync(join(t.worktree, "check-ran"))).toBe(false);
  expect(store.allNeeds().map((n) => n.status)).toEqual(["installing"]);
  store.setNeedStatus("repo", "probe", "ready");
  expect(store.allNeeds().map((n) => n.status)).toEqual(["ready"]);
  // A later digest reads `ready` and lists no need as not ready.
  expect(needsNotReady(store)).toEqual([]);
  store.close();
});

test("the Engineer role text lets a worktree install and keeps the machine install ban", () => {
  const text = readFileSync(
    join(import.meta.dir, "../../../roles/engineer-reference.md"),
    "utf8",
  ).replace(/\s+/g, " ");
  expect(text).toContain("devd needs add");
  expect(text).toContain("Install no machine tool and write no config");
  expect(text).toContain("A missing card-level or repo-level dependency is yours to install");
});

/** A fake clock whose sleep gives up one turn of the event loop, so a polling wait spins fast. */
class TurnClock extends FakeClock {
  override sleep(): Promise<void> {
    return new Promise((r) => setImmediate(r));
  }
}
const turnClock = new TurnClock(1_000);
/** A few turns of the event loop: enough for a pending wait to show that it has not returned. */
const turn = async () => {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
};

async function installAndWait(check: string) {
  const t = rig();
  const added = await t.cli(
    ["needs", "add", "probe", "--level", "repo", "--install", "touch ready", "--check", check],
    t.worktree,
  );
  expect(added.code).toBe(0);
  // The fake detach holds the install: the real `needs exec` runs when the test releases it.
  const started: string[][] = [];
  const unexpected = async (): Promise<never> => {
    throw new Error("only detach");
  };
  const runner: SessionRunner = {
    start: unexpected,
    stop: unexpected,
    resume: unexpected,
    status: unexpected,
    usage: unexpected,
    buckets: unexpected,
    idle: unexpected,
    pane: unexpected,
    sendKeys: unexpected,
    activity: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    once: unexpected,
    detach: async (argv) => {
      started.push([...argv]);
      return ok(undefined);
    },
  };
  const withRunner: Partial<CliDeps> = { clock: turnClock, runner: () => runner };
  const install = await t.cli(["needs", "install", "probe"], t.worktree, {}, withRunner);
  expect(install.code).toBe(0);
  expect(t.store().listNeeds("repo")[0]?.status).toBe("installing");
  let done: number | null = null;
  const waiting = t
    .cli(["needs", "wait", "probe"], t.worktree, {}, { clock: turnClock })
    .then((r) => {
      done = r.code;
      return r;
    });
  await turn();
  // The install has not ended, so the wait has not returned.
  expect(done).toBeNull();
  const exec = await t.cli(started[0]?.slice(0) ?? ["none"], t.worktree, {}, { clock: turnClock });
  const waited = await waiting;
  return { exec, waited, status: t.store().listNeeds("repo")[0]?.status };
}

test("devd needs wait stays pending while the install runs and returns ready for a passing check", async () => {
  const r = await installAndWait("test -f ready");
  expect(r.exec.code).toBe(0);
  expect(r.waited.code).toBe(0);
  expect(r.waited.out).toContain("probe ready");
  expect(r.status).toBe("ready");
});

test("devd needs wait returns missing, with exit 1, for a check that always fails", async () => {
  const r = await installAndWait("false");
  expect(r.exec.code).toBe(1);
  expect(r.waited.code).toBe(1);
  expect(r.waited.out).toContain("probe missing");
  expect(r.status).toBe("missing");
});
