import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { VERSION } from "../../../src/core/version.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { configuredWorker, routedTransport } from "../../helpers/fake-worker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { cacheLaunchCard } from "../../helpers/launch-card.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// A test starts one spawn. It runs up to 12 git children in a row (the preflight checks,
// then the card's worktree), each killed at its 60 s deadline; plus cleanup.
setDefaultTimeout(12 * 60_000 + 30_000);

const SSH = { host: "vm-1", user: "dev", key: "/home/u/.ssh/id_ed25519" };

const gce = (instance: string): ProviderConfig => ({
  kind: "gce",
  project: "p",
  zone: "z",
  instance,
  account: "x",
});

type Fixture = {
  /** `release.repo` of the HQ config; absent means the sync has no release to install. */
  readonly repo?: string;
  /** What the install does on a worker: the version it leaves, an exit with stderr, or a throw. */
  readonly install?: (machine: string) => string | { exit: number; stderr: string } | "throw";
  /** The power record of each worker; default `running`. */
  readonly power?: "running" | "stopping";
  /** Fake time each install takes; after it, a sweep tries to stop each worker synced so far. */
  readonly installMs?: number;
};

/** What the sweep's stop of a machine answers. */
function sweepStop(store: Store, machine: string): string {
  const seen = store.getMachinePower(machine);
  if (seen === null) throw new Error("no power row");
  return store.beginMachineStop({ seen, stopper: "sweep", lease_until: 0 });
}

/**
 * `devd spawn engineer` over running workers, each with a provider and a `running` power
 * record, that print the given versions for `devd --version`. HQ's version is 9.9.9.
 */
async function spawnOver(initial: Record<string, string>, fx: Fixture = {}) {
  const printed = { ...initial };
  const installs: string[] = [];
  const heldDuringInstall: string[][] = [];
  const stopsDuringInstall: string[] = [];
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
  const aliases = Object.keys(printed);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      projects: { p1: { repo: repo.dir } },
      machines: Object.fromEntries(
        aliases.map((a) => [
          a,
          { slots: 1, ssh: SSH, repos: { p1: [`/r/${a}`] }, provider: gce(`i-${a}`) },
        ]),
      ),
      ...(fx.repo === undefined ? {} : { release: { repo: fx.repo } }),
    }),
  );
  writeRepoConfig(repo.dir);
  const clock = new SupervisedClock(1_000_000);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const machine of aliases)
    opened.value.setMachinePower({
      machine,
      state: fx.power ?? "running",
      changed_at: 0,
      idle_polls: 0,
    });
  cacheLaunchCard(opened.value, "MOX-9", clock.now());
  opened.value.close();
  const answers: Record<string, "running"> = {};
  for (const a of aliases) answers[`i-${a}`] = "running";
  const providers = fakeProviders(answers);
  const install = (call: { machine: string; argv: readonly string[] }) => {
    expect(call.argv).toEqual(["env", `DEVD_RELEASE_REPO=${fx.repo}`, "bash", "-s", "--", "9.9.9"]);
    installs.push(call.machine);
    const during = Store.open(dbPath, clock);
    if (!during.ok) throw new Error(during.error.kind);
    heldDuringInstall.push(during.value.activeSpawnIntents(call.machine));
    if (fx.installMs !== undefined) {
      clock.advance(fx.installMs);
      stopsDuringInstall.push(...installs.map((a) => `${a} ${sweepStop(during.value, a)}`));
    }
    during.value.close();
    const did = fx.install?.(call.machine) ?? "9.9.9";
    if (did === "throw") throw new Error("ssh fell over");
    if (typeof did !== "string") return ran(did.exit, "", did.stderr);
    printed[call.machine] = did;
    return ran(0, "");
  };
  const transport = routedTransport((call) => {
    if (call.argv.join(" ") === "devd --version") return ran(0, `${printed[call.machine]}\n`);
    if (call.argv.join(" ") === "gh auth status") return ran(1, "");
    if (call.argv[0] === "env" && call.argv.includes("bash")) return install(call);
    const set = configuredWorker(call.argv);
    if (set !== undefined) return set;
    if (call.argv.join(" ") === "devd worker start") {
      const req = StartRequest.parse(JSON.parse(call.opts.stdin ?? ""));
      return ran(
        0,
        `${JSON.stringify({
          result: "started",
          session_id: req.attempt,
          name: `eng:${req.card}`,
          handle: "h1",
          cwd: `${req.repo_path}/.devd/worktrees/${req.card}`,
          branch: `devd/${req.card}`,
          secret_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        })}\n`,
      );
    }
    throw new Error(`unexpected call ${call.argv.join(" ")}`);
  });
  const runner = new FakeSessionRunner(async () => {
    throw new Error("no devd call is expected");
  });
  let out = "";
  let errText = "";
  const deps: CliDeps = {
    clock,
    cwd: repo.dir,
    which: whichAll,
    probe: fakeProbe(),
    version: TEST_VERSION,
    tracker: () => {
      throw new Error("no tracker is reached");
    },
    reviewer: () => {
      throw new Error("no reviewer is reached");
    },
    verifyResults: storedVerifyResults,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host is reached");
    },
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      PATH: "/usr/bin:/bin",
      HOME: home,
    },
    transport,
    providers: providers.factory,
    runner: runner.factory(),
    readStdin: async () => "",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      errText += t;
    },
  };
  const code = await main(
    [
      "spawn",
      "engineer",
      "--card",
      "MOX-9",
      "--project",
      "p1",
      "--override",
      "--reason",
      "worker placement fixture",
    ],
    deps,
  );
  const reopened = Store.open(dbPath, clock);
  if (!reopened.ok) throw new Error(reopened.error.kind);
  const rows = reopened.value.listSessions();
  const heldAfter = aliases.flatMap((a) => reopened.value.activeSpawnIntents(a));
  reopened.value.close();
  return {
    code,
    out,
    err: errText,
    rows,
    installs,
    heldDuringInstall,
    stopsDuringInstall,
    heldAfter,
    workerStarts: transport.calls.filter((c) => c.argv.join(" ") === "devd worker start"),
    providerStarts: providers.calls.filter((c) => c.method === "start"),
  };
}

const REPO = "acme/devd";
const DIFFERS = "devd differs on w1 (0.0.1, HQ 9.9.9)";

describe("devd spawn engineer syncs a running worker whose devd differs from HQ's", () => {
  test("the only worker is stale: it gets HQ's devd and takes the Engineer", async () => {
    const r = await spawnOver({ w1: "0.0.1" }, { repo: REPO });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toBe("w1/eng:MOX-9\n");
    expect(r.installs).toEqual(["w1"]);
    expect(r.workerStarts.map((c) => c.machine)).toEqual(["w1"]);
    expect(r.rows.map((row) => row.machine)).toEqual(["w1"]);
    expect(r.providerStarts).toEqual([]);
  });

  test("the spawn holds the worker against the sweep during the install, and not after", async () => {
    const r = await spawnOver({ w1: "0.0.1" }, { repo: REPO });
    expect(r.heldDuringInstall.map((ids) => ids.length)).toEqual([1]);
    expect(r.heldAfter).toEqual([]);
  });

  test("installs longer than the claim's lifetime: the sweep is still refused on each held worker", async () => {
    const r = await spawnOver(
      { w1: "0.0.1", w2: "9.9.9", w3: "0.0.2" },
      { repo: REPO, installMs: 16 * 60_000 },
    );
    expect(r.code).toBe(0);
    // The second line is w1's claim 32 minutes old, while w3 installs.
    expect(r.stopsDuringInstall).toEqual([
      "w1 spawn-in-flight",
      "w1 spawn-in-flight",
      "w3 spawn-in-flight",
    ]);
    expect(r.installs).toEqual(["w1", "w3"]);
    expect(r.heldAfter).toEqual([]);
  });

  test("each stale worker is synced once, one after the other; a current one is not", async () => {
    const r = await spawnOver({ w1: "0.0.1", w2: "9.9.9", w3: "0.0.2" }, { repo: REPO });
    expect(r.code).toBe(0);
    expect(r.installs).toEqual(["w1", "w3"]);
    expect(r.rows).toHaveLength(1);
    expect(r.heldAfter).toEqual([]);
  });

  test("a failed install on one worker: the Engineer goes to the current worker", async () => {
    const r = await spawnOver(
      { w1: "0.0.1", w2: "9.9.9" },
      { repo: REPO, install: () => ({ exit: 1, stderr: "boom\n" }) },
    );
    expect(r.err).toBe("");
    expect(r.out).toBe("w2/eng:MOX-9\n");
    expect(r.installs).toEqual(["w1"]);
    expect(r.rows.map((row) => row.machine)).toEqual(["w2"]);
  });

  test("a worker with a newer devd: no install, the Engineer starts there", async () => {
    const r = await spawnOver({ w1: "99.0.0" }, { repo: REPO });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toBe("w1/eng:MOX-9\n");
    expect(r.installs).toEqual([]);
    expect(r.workerStarts.map((c) => c.machine)).toEqual(["w1"]);
  });

  const refused: [string, Record<string, string>, Fixture, string, string[]][] = [
    [
      "the install fails",
      { w1: "0.0.1" },
      { repo: REPO, install: () => ({ exit: 1, stderr: "boom\n" }) },
      `${DIFFERS}: machine w1: devd sync failed: failed: boom`,
      ["w1"],
    ],
    [
      "the install leaves the old version",
      { w1: "0.0.1" },
      { repo: REPO, install: () => "0.0.1" },
      `${DIFFERS}: machine w1: devd sync failed: failed: still 0.0.1 after install`,
      ["w1"],
    ],
    [
      "the transport throws",
      { w1: "0.0.1" },
      { repo: REPO, install: () => "throw" },
      `${DIFFERS}: ssh fell over`,
      ["w1"],
    ],
    [
      "HQ has no release repo",
      { w1: "0.0.1" },
      {},
      `${DIFFERS}: machine w1: devd sync failed: failed: no release repo (set DEVD_RELEASE_REPO or release.repo)`,
      [],
    ],
    [
      "the worker is being stopped",
      { w1: "0.0.1" },
      { repo: REPO, power: "stopping" },
      `${DIFFERS}: machine w1 is being stopped`,
      [],
    ],
  ];
  for (const [name, printed, fx, text, installs] of refused) {
    test(`${name}: refused with the cause, no row, no start`, async () => {
      const r = await spawnOver(printed, fx);
      expect(r.code).toBe(1);
      expect(r.err).toContain(text);
      expect(r.err).not.toContain("run devd machine sync");
      expect(r.installs).toEqual(installs);
      expect(r.rows).toEqual([]);
      expect(r.workerStarts).toEqual([]);
      expect(r.providerStarts).toEqual([]);
      expect(r.heldAfter).toEqual([]);
    });
  }

  test("HQ's version is deps.version, not the built VERSION", async () => {
    expect(VERSION).not.toBe(TEST_VERSION);
    const r = await spawnOver({ w1: VERSION });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`devd differs on w1 (${VERSION}, HQ 9.9.9)`);
    expect(r.workerStarts).toEqual([]);
    expect(r.rows).toEqual([]);
  });
});
