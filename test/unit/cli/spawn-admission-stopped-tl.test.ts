/** The stopped-TL refusal of `devd spawn` does not apply to a tick start under `start_without_tl`. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import { inAutomaticFill } from "../../../src/sessions/automatic-admission.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { configuredWorker, routedTransport, startedReply } from "../../helpers/fake-worker.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { TEST_VERSION, writeRepoConfig } from "../../helpers/preflight.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TEXT = "## Acceptance criteria\n\nC1 | kind: unit | assert: Works.\n";
const STOPPED = "project sby is stopped; resume its TL first";

function world(startWithoutTl: boolean) {
  const home = homeWith({});
  const repo = tempDir();
  writeRepoConfig(repo);
  const config = Config.parse({
    claude_model: "claude-sonnet-5-5",
    projects: { sby: { repo, connection: "c", tracker_project: "sby" } },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "SBY",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "Doing", in_review: "Review", done: "Done" },
      },
    },
    machines: {
      hq: { slots: 4, engineers: false },
      w: { slots: 4, ssh: { host: "worker", user: "u", key: "/k" }, repos: { sby: ["/r"] } },
    },
    tick: { auto_spawn: true, start_without_tl: startWithoutTl },
  });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "s-tl",
    name: "tl:sby",
    role: "tl",
    card_id: null,
    project: "sby",
    machine: "hq",
    runtime: "claude",
    handle: "h-tl",
    cwd: "/unused",
    status: "running",
    started_at: clock.now(),
    secret_hash: "a".repeat(64),
  });
  store.recordSessionExit("s-tl", "stop");
  specPass(store, "w_SBY-24", TEXT, "T");
  const tracker = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "review", name: "Review" },
    { id: "doing", name: "Doing" },
  ]);
  tracker.put("SBY-24", "Todo", "T", TEXT, { project: "sby", projectId: "sby" });
  const starts: StartRequest[] = [];
  const transport = routedTransport(({ argv, opts }) => {
    if (argv.join(" ") === "devd --version") return ran(0, TEST_VERSION);
    if (argv.join(" ") === "devd worker login") return ran(0, JSON.stringify({ logged_in: true }));
    const configured = configuredWorker(argv, ["sby"]);
    if (configured !== undefined) return configured;
    if (argv[0] === "sh") return ran(0);
    if (argv.join(" ") === "devd worker start") {
      const req = StartRequest.parse(JSON.parse(opts.stdin ?? "{}"));
      starts.push(req);
      const reply = startedReply({
        session_id: req.attempt,
        name: `eng:${req.card}`,
        native_session_id: "11111111-1111-4111-8111-111111111112",
      });
      if (!reply.ok) throw new Error("invalid fixture reply");
      return ran(0, JSON.stringify(reply.value));
    }
    throw new Error(`unexpected worker call: ${argv.join(" ")}`);
  });
  let stderr = "";
  const deps = {
    ...depsFor(
      { home, clock, env: { K: "key" }, transport },
      () => {},
      (t) => {
        stderr += t;
      },
    ),
    cwd: repo,
    tracker: fakeFactory({ c: tracker }).factory,
    runner: () => new StubRunner(),
    preflightFailures: async () => [],
    version: TEST_VERSION,
  };
  const manualArgv = ["spawn", "engineer", "--card", "SBY-24", "--project", "sby"];
  // The tick's own start names no head machine.
  const tickArgv = [...manualArgv, "--no-hq"];
  return {
    store,
    starts,
    error: () => stderr,
    /** The tick's own in-process spawn: the automatic fill context, with no lead probed. */
    tick: () =>
      inAutomaticFill({ project: "sby", attempt: null, remainingMs: () => 5_000 }, () =>
        main(tickArgv, deps),
      ),
    manual: () => main(manualArgv, deps),
  };
}

test("a tick start with start_without_tl on and the TL stopped is admitted", async () => {
  const w = world(true);
  try {
    const code = await w.tick();
    expect({ code, stderr: w.error(), starts: w.starts.length }).toEqual({
      code: 0,
      stderr: "",
      starts: 1,
    });
  } finally {
    w.store.close();
  }
});

test("a tick start with start_without_tl off and the TL stopped is refused as stopped", async () => {
  const w = world(false);
  try {
    expect(await w.tick()).not.toBe(0);
    expect(w.error()).toContain(STOPPED);
    expect(w.starts).toEqual([]);
  } finally {
    w.store.close();
  }
});

test("a manual spawn for a stopped project is refused whatever start_without_tl says", async () => {
  for (const flag of [true, false]) {
    const w = world(flag);
    try {
      expect(await w.manual()).not.toBe(0);
      expect(w.error()).toContain(STOPPED);
      expect(w.starts).toEqual([]);
    } finally {
      w.store.close();
    }
  }
});
