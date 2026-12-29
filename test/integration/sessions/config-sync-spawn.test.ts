/** A spawn on a worker whose devd already matches HQ's still copies HQ's `teams` first. */
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { configuredWorker, type RoutedCall, routedTransport } from "../../helpers/fake-worker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { HQ_SSH } from "../../helpers/hq-world.ts";
import { cacheLaunchCard } from "../../helpers/launch-card.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// One spawn runs several git children in a row, as in spawn-stale-worker.test.ts.
setDefaultTimeout(12 * 60_000 + 30_000);

/** One fake worker config file; a write is a compare-and-rename of the stdin bytes. */
type FakeWorker = { text: string; writeFails?: boolean; writes: number };

function write(w: FakeWorker, stdin: string) {
  if (w.writeFails) return ran(4);
  const [oldB64 = "", newB64 = ""] = stdin.split("\n");
  if (Buffer.from(w.text, "utf8").toString("base64") !== oldB64) return ran(3);
  w.text = Buffer.from(newB64, "base64").toString("utf8");
  w.writes++;
  return ran(0);
}

const worker = (projects: object): FakeWorker => ({
  text: `${JSON.stringify({ keep: 1, projects })}\n`,
  writes: 0,
});
const read = (w: FakeWorker) => JSON.parse(w.text);

/** The reply of a worker that starts the session of a start request. */
function started(stdin: string) {
  const req = StartRequest.parse(JSON.parse(stdin));
  const reply = {
    result: "started",
    session_id: req.attempt,
    name: `eng:${req.card}`,
    handle: "h1",
    cwd: `${req.repo_path}/.devd/worktrees/${req.card}`,
    branch: `devd/${req.card}`,
    secret_hash: "a".repeat(64),
  };
  return ran(0, `${JSON.stringify(reply)}\n`);
}

/** What a worker with a devd that matches HQ's answers to each call of one spawn. */
function workerAnswer(w: FakeWorker, call: RoutedCall, seen: string[]) {
  const line = call.argv.join(" ");
  if (line === "devd --version") return ran(0, "9.9.9\n");
  if (line === "gh auth status") return ran(1, "");
  const isConfig = call.argv[0] === "sh" && call.argv[4] === "~/.devd/config.json";
  if (isConfig)
    return (call.argv[2] ?? "").includes("flock")
      ? write(w, call.opts.stdin ?? "")
      : ran(0, w.text);
  if ((call.argv[2] ?? "").includes("flock")) return ran(0);
  if (line === "devd worker start") {
    seen.push("start");
    return started(call.opts.stdin ?? "");
  }
  const set = configuredWorker(call.argv);
  if (set === undefined) throw new Error(`unexpected call ${line}`);
  return set;
}

/** A real `devd spawn engineer` over one fake worker whose devd already matches HQ's. */
async function spawnOn(w: FakeWorker) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
  const hq = JSON.stringify({
    claude_model: "claude-opus-5-5",
    projects: { p1: { repo: repo.dir, teams: ["AGX", "FRX"] } },
    machines: { w1: { slots: 1, ssh: HQ_SSH, repos: { p1: ["/r/w1"] } } },
  });
  writeFileSync(join(home, ".devd", "config.json"), hq);
  writeRepoConfig(repo.dir);
  const sc = new SupervisedClock(1_000_000);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, sc);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.setMachinePower({ machine: "w1", state: "running", changed_at: 0, idle_polls: 0 });
  cacheLaunchCard(opened.value, "MOX-9", sc.now());
  opened.value.close();
  const seen: string[] = [];
  const transport = routedTransport((call) => workerAnswer(w, call, seen));
  let err = "";
  const deps: CliDeps = {
    clock: sc,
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
    runner: new FakeSessionRunner(async () => {
      throw new Error("no devd call is expected");
    }).factory(),
    readStdin: async () => "",
    out: () => {},
    err: (t) => {
      err += t;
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
      "fixture",
    ],
    deps,
  );
  return { code, err, seen };
}

test("a spawn on a worker with a stale value leaves it holding HQ's value before the session starts", async () => {
  const w = worker({ p1: { repo: "/r/w1", teams: ["FRX"] } });
  const res = await spawnOn(w);
  expect(res.err).toBe("");
  expect(res.code).toBe(0);
  expect(read(w).projects.p1.teams).toEqual(["AGX", "FRX"]);
  expect(w.writes).toBe(1);
  expect(res.seen.at(-1)).toBe("start");
});

test("a spawn on a worker whose write fails is refused with the worker, project and key", async () => {
  const w = worker({ p1: { repo: "/r/w1", teams: ["FRX"] } });
  w.writeFails = true;
  const res = await spawnOn(w);
  expect(res.code).not.toBe(0);
  expect(res.err).toContain("machine w1: project p1 key teams differs from HQ");
  expect(res.seen).not.toContain("start");
});
