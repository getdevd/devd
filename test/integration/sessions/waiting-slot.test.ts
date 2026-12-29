import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner, inProcessDevd } from "../../helpers/fake-runner.ts";
import { FakeSlotPorts } from "../../helpers/fake-slot-ports.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { cacheLaunchCard } from "../../helpers/launch-card.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Two spawns, each up to 12 git children killed at their 60 s deadline.
setDefaultTimeout(2 * 12 * 60_000 + 30_000);

/** A runner whose stop ends the session's slot process, as stopping a real unit does. */
class EndingRunner extends FakeSessionRunner {
  readonly #ports: FakeSlotPorts;
  constructor(ports: FakeSlotPorts, ...rest: ConstructorParameters<typeof FakeSessionRunner>) {
    super(...rest);
    this.#ports = ports;
  }
  override async stop(session: SessionRef) {
    const res = await super.stop(session);
    const pid = this.#ports.servers.get(session.sessionId);
    if (pid !== undefined) this.#ports.alive.delete(pid);
    this.#ports.tmux.clear();
    return res;
  }
}

/** The real spawn path at a box of one slot, the real `devd waiting`, and the tick's stop. */
test("a waiting Engineer frees its slot and a second card is admitted into it", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", projects: { p1: { repo: repo.dir } } }),
  );
  writeRepoConfig(repo.dir);
  const clock = new SupervisedClock(1_000_000);
  const box = { dir: tempDir(), ports: new FakeSlotPorts() };
  const env = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    PATH: "/usr/bin:/bin",
    HOME: home,
    DEVD_BOX_DIR: box.dir,
    DEVD_BOX_MAX_CHILDREN: "1",
  };
  const base = {
    clock,
    cwd: repo.dir,
    which: whichAll,
    probe: fakeProbe(),
    version: TEST_VERSION,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
  };
  const fake = new EndingRunner(
    box.ports,
    inProcessDevd({
      ...base,
      runner: () => {
        throw new Error("a session never starts another session here");
      },
    }),
  );
  const open = (): Store => {
    const res = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!res.ok) throw new Error(res.error.kind);
    return res.value;
  };
  async function cli(argv: readonly string[], callerEnv: Record<string, string> = env) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      ...base,
      env: callerEnv,
      slotPorts: () => box.ports,
      runner: fake.factory(),
      readStdin: async () => "",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
    };
    if (argv[0] === "spawn") {
      const db = open();
      try {
        cacheLaunchCard(db, argv[argv.indexOf("--card") + 1] ?? "", clock.now());
      } finally {
        db.close();
      }
    }
    const launch =
      argv[0] === "spawn" ? [...argv, "--override", "--reason", "launch fixture"] : argv;
    const code = await main(launch, deps);
    return { code, out, err };
  }
  const slots = () => readdirSync(join(box.dir, "slots")).sort();

  const first = await cli(["spawn", "engineer", "--card", "A-1"]);
  expect(first.code).toBe(0);
  expect(slots()).toHaveLength(1);
  // The box is at its limit, with the live slot file of the first session in place.
  const full = await cli(["spawn", "engineer", "--card", "A-2"]);
  expect(full.code).toBe(1);
  expect(full.err).toContain("box full: 1/1");

  const db = open();
  const row = db.sessionsNamed("eng:A-1")[0];
  if (row === undefined) throw new Error("no session");
  const sessionEnv = {
    ...env,
    DEVD_SESSION_ID: row.session_id,
    DEVD_SESSION_SECRET: fake.secretOf(row.session_id),
    DEVD_ROLE: "engineer",
    DEVD_CARD: "A-1",
    DEVD_PROJECT: "p1",
  };
  // A wait on a command needs a run in flight: a live start of a verify.
  db.appendEvent("command.started", {
    session: row.session_id,
    card: "A-1",
    command: "verify",
    pid: process.pid,
    host: hostname(),
  });
  expect(
    await cli(
      ["waiting", "the nightly build", "--until", "command:verify", "--minutes", "30"],
      sessionEnv,
    ),
  ).toMatchObject({
    code: 0,
  });
  expect(db.getSession(row.session_id)?.wait_reason).toBe("the nightly build");

  // `devd tick` stops the waiting Engineer; the stop ends its process, as a real one does.
  db.close();
  const tick = await cli(["tick"]);
  expect(tick.err).toBe("");
  expect(fake.stops).toEqual([row.session_id]);
  const after = open();
  expect(after.runningSessions().map((r) => r.session_id)).toEqual([]);
  after.close();

  const second = await cli(["spawn", "engineer", "--card", "A-2"]);
  expect(second.err).toBe("");
  expect(second.code).toBe(0);
  // The live slot files hold the second session only.
  expect(slots()).toHaveLength(1);
  expect(slots()[0]).toContain("A-2");
});
