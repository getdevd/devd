import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import type { Config, ProviderConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { VERSION } from "../../../src/core/version.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { MachineProvider } from "../../../src/machines/types.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import type { TransportError } from "../../../src/remote/transport.ts";
import {
  describeSpawnError,
  type SpawnDeps,
  type SpawnRequest,
  spawnSession,
} from "../../../src/sessions/spawn.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import {
  configuredWorker,
  fakeWorker,
  routedTransport,
  startedReply,
} from "../../helpers/fake-worker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { cacheLaunchCard } from "../../helpers/launch-card.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = LinearId.parse("MOX-9");
const ID = "11111111-1111-4111-8111-111111111111";
const SSH = { host: "vm", user: "dev", key: "/k" };
const GCE: ProviderConfig = { kind: "gce", project: "p", zone: "z", instance: "i", account: "x" };
const worker1 = { slots: 1, ssh: SSH, repos: { p1: ["/r/w1"] } };
const worker2 = { slots: 1, ssh: SSH, repos: { p1: ["/r/w2"] } };

type Machines = NonNullable<Config["machines"]>;

/**
 * A spawn of MOX-9 over fake workers. `down` machines do not answer `devd --version`
 * until `ensure` starts them; every call of `ensure` is recorded.
 */
function rig(machines: Machines, down: readonly string[] = []) {
  const clock = new SupervisedClock(0);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const started = new Set<string>();
  const ensured: string[] = [];
  const transport = routedTransport((call) =>
    down.includes(call.machine) && !started.has(call.machine)
      ? err<TransportError>({ kind: "unreachable", detail: "no route" })
      : ran(0, VERSION),
  );
  const worker = fakeWorker([startedReply()]);
  const runner = new FakeSessionRunner(async () => {
    throw new Error("no devd call is expected");
  });
  const deps: SpawnDeps = {
    store,
    runner,
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    rolesDir: tempDir(),
    machines,
    transport,
    worker,
    ensure: async (alias) => {
      ensured.push(alias);
      started.add(alias);
      return ok(undefined);
    },
  };
  const spawn = (over: Partial<SpawnRequest> = {}) =>
    spawnSession(
      {
        target: { role: "engineer", card: CARD },
        prompt: undefined,
        cwd: "/hq/repo",
        env: {},
        sessionId: ID,
        repo: "/hq/repo",
        project: "p1",
        ...over,
      },
      deps,
    );
  /** The card's home worktree on w1, as a spawn that ended left it. */
  const homeOnW1 = (retained = false) =>
    store.recordWorktree({
      card_id: CARD,
      machine: "w1",
      path: "/r/w1/.devd/worktrees/MOX-9",
      branch: "devd/MOX-9",
      created_at: 0,
      ...(retained ? { retained: true } : {}),
    });
  const busy = (machine: string) =>
    store.insertSession({
      session_id: "22222222-2222-4222-8222-222222222222",
      name: "eng:MOX-1",
      role: "engineer",
      card_id: "MOX-1",
      runtime: "claude",
      project: "p1",
      status: "running",
      started_at: 0,
      machine,
      handle: "h",
      cwd: `/r/${machine}/.devd/worktrees/MOX-1`,
    });
  return { store, worker, ensured, spawn, homeOnW1, busy };
}

function textOf(res: Result<unknown, Parameters<typeof describeSpawnError>[0]>): string {
  if (res.ok) throw new Error("expected a refusal");
  return describeSpawnError(res.error);
}

describe("a new Engineer on a named machine", () => {
  test("it places on the named w2 although the card's home worktree is on w1", async () => {
    const r = rig({ w1: worker1, w2: worker2 });
    r.homeOnW1();
    const res = await r.spawn({ machine: "w2" });
    expect(res.ok).toBe(true);
    expect(r.worker.starts.map((s) => s.alias)).toEqual(["w2"]);
    expect(r.store.getSession(ID)?.machine).toBe("w2");
  });

  test("without a named machine it places on the home machine w1", async () => {
    const r = rig({ w1: worker1, w2: worker2 });
    r.homeOnW1();
    expect((await r.spawn()).ok).toBe(true);
    expect(r.worker.starts.map((s) => s.alias)).toEqual(["w1"]);
  });

  test("a stopped w2 with a provider is started once and takes the Engineer", async () => {
    const r = rig({ w1: worker1, w2: { ...worker2, provider: GCE } }, ["w2"]);
    r.store.setMachinePower({ machine: "w2", state: "stopped", changed_at: 0, idle_polls: 0 });
    const res = await r.spawn({ machine: "w2" });
    expect(res.ok).toBe(true);
    expect(r.ensured).toEqual(["w2"]);
    expect(r.worker.starts.map((s) => s.alias)).toEqual(["w2"]);
  });

  test("HQ named for a card of two repositories places on HQ", async () => {
    const a = await GitRepo.create({ "README.md": "a\n" }, tempDir());
    const b = await GitRepo.create({ "README.md": "b\n" }, tempDir());
    writeRepoConfig(a.dir);
    writeRepoConfig(b.dir);
    const r = rig({
      hq: { slots: 1, engineers: true },
      w1: { ...worker1, repos: { p1: ["/r/w1"], p2: ["/r/w1b"] } },
    });
    const res = await r.spawn({
      machine: "hq",
      cwd: a.dir,
      repo: a.dir,
      repoKey: "p1",
      repos: [
        { key: "p1", path: a.dir },
        { key: "p2", path: b.dir },
      ],
    });
    expect(res.ok && res.value.address).toBe("hq/eng:MOX-9");
    expect(r.store.getSession(ID)?.machine).toBe("hq");
    expect(r.worker.starts).toEqual([]);
    expect(r.ensured).toEqual([]);
  });
});

describe("a named machine that cannot take the Engineer refuses; no other machine is used", () => {
  // w3 is stopped with a provider: a spawn that fell back would start it.
  const spare = { w3: { ...worker1, repos: { p1: ["/r/w3"] }, provider: GCE } };
  const cases: {
    name: string;
    machines: Machines;
    down?: string[];
    full?: boolean;
    over?: Partial<SpawnRequest>;
    says: string[];
    code?: "no-fit";
  }[] = [
    { name: "w2 full", machines: { w1: worker1, w2: worker2 }, full: true, says: ["w2: full"] },
    {
      name: "w2 unreachable and not stopped",
      machines: { w1: worker1, w2: { ...worker2, provider: GCE } },
      down: ["w2"],
      says: ["not reachable: w2"],
    },
    {
      name: "w2 with engineers false",
      machines: { w1: worker1, w2: { ...worker2, engineers: false } },
      says: ["w2: takes no Engineers"],
      code: "no-fit",
    },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const r = rig({ ...c.machines, ...spare }, [...(c.down ?? []), "w3"]);
      r.store.setMachinePower({ machine: "w3", state: "stopped", changed_at: 0, idle_polls: 0 });
      r.store.setMachinePower({ machine: "w2", state: "running", changed_at: 0, idle_polls: 0 });
      if (c.full === true) r.busy("w2");
      const res = await r.spawn({ machine: "w2", ...c.over });
      const text = textOf(res);
      expect(text).toContain(c.code ?? "no-free-machine");
      for (const s of c.says) expect(text).toContain(s);
      expect(r.worker.starts).toEqual([]);
      expect(r.store.getSession(ID)).toBeNull();
      expect(r.ensured).toEqual([]);
    });
  }

  test("a card with a retained worktree refuses before stopped w2 is started", async () => {
    const r = rig({ w1: worker1, w2: { ...worker2, provider: GCE } }, ["w2"]);
    r.store.setMachinePower({ machine: "w2", state: "stopped", changed_at: 0, idle_polls: 0 });
    r.homeOnW1(true);
    const text = textOf(await r.spawn({ machine: "w2" }));
    expect(text).toContain("retained worktree w1:/r/w1/.devd/worktrees/MOX-9");
    expect(r.ensured).toEqual([]);
    expect(r.worker.starts).toEqual([]);
  });
});

describe("devd spawn engineer --machine", () => {
  /** The CLI over a real config: w1 and w2 take p1, and w3 is stopped with a provider. */
  async function cliRig(maxEngineers?: number) {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
    writeRepoConfig(repo.dir);
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        projects: { p1: { repo: repo.dir } },
        machines: {
          w1: worker1,
          w2: worker2,
          w3: { ...worker1, repos: { p1: ["/r/w3"] }, provider: GCE },
        },
        ...(maxEngineers === undefined ? {} : { maxEngineers }),
      }),
    );
    const clock = new SupervisedClock(1_000_000);
    const store = () => {
      const res = Store.open(join(home, ".devd", "devd.db"), clock);
      if (!res.ok) throw new Error(res.error.kind);
      return res.value;
    };
    const transport = routedTransport((call) => {
      if (call.machine === "w3") return err<TransportError>({ kind: "unreachable", detail: "x" });
      if (call.argv.join(" ") === "devd --version") return ran(0, TEST_VERSION);
      const set = configuredWorker(call.argv);
      if (set !== undefined) return set;
      if (call.argv.join(" ") !== "devd worker start")
        return err<TransportError>({ kind: "unreachable", detail: "x" });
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
          secret_hash: "a".repeat(64),
        })}\n`,
      );
    });
    const providerStarts: string[] = [];
    const provider: MachineProvider = {
      async start() {
        providerStarts.push("start");
        return ok(undefined);
      },
      async stop() {
        return ok(undefined);
      },
      async identity() {
        return ok({ id: "x", probe: ["true"] });
      },
      async status() {
        return ok({ state: "stopped", raw: "TERMINATED" });
      },
    };
    async function cli(argv: readonly string[]) {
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
        providers: () => provider,
        runner: new FakeSessionRunner(async () => {
          throw new Error("no devd call is expected");
        }).factory(),
        readStdin: async () => "",
        out: (t) => {
          out += t;
        },
        err: (t) => {
          errText += t;
        },
      };
      const db = store();
      try {
        cacheLaunchCard(db, "MOX-9", clock.now());
      } finally {
        db.close();
      }
      const command = [...argv, "--override", "--reason", "named machine fixture"];
      const code = await main(command, deps);
      return { code, out, err: errText };
    }
    const starts = () =>
      transport.calls.filter((c) => c.argv.join(" ") === "devd worker start").map((c) => c.machine);
    return { cli, store, starts, providerStarts };
  }

  test("the flag reaches placement: w2 takes the Engineer although its home is on w1", async () => {
    const s = await cliRig();
    const db = s.store();
    db.recordWorktree({
      card_id: CARD,
      machine: "w1",
      path: "/r/w1/.devd/worktrees/MOX-9",
      branch: "devd/MOX-9",
      created_at: 0,
    });
    db.close();
    const res = await s.cli(["spawn", "engineer", "--card", "MOX-9", "--machine", "w2"]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(res.out).toBe("w2/eng:MOX-9\n");
    expect(s.starts()).toEqual(["w2"]);
  });

  test("a reached Engineer cap refuses with the cap text and starts nothing", async () => {
    const s = await cliRig(1);
    const db = s.store();
    db.insertSession({
      session_id: "22222222-2222-4222-8222-222222222222",
      name: "eng:MOX-1",
      role: "engineer",
      card_id: "MOX-1",
      runtime: "claude",
      project: "p1",
      status: "running",
      started_at: 0,
      machine: "w1",
      handle: "h",
      cwd: "/r/w1/.devd/worktrees/MOX-1",
    });
    db.setMachinePower({ machine: "w3", state: "stopped", changed_at: 0, idle_polls: 0 });
    db.close();
    const res = await s.cli(["spawn", "engineer", "--card", "MOX-9", "--machine", "w2"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain(
      "devd spawn: refused: engineer cap 1 reached (1 Engineers run); nothing was created",
    );
    expect(s.starts()).toEqual([]);
    expect(s.providerStarts).toEqual([]);
  });
});
