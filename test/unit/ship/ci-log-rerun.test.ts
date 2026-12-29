import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { shipCommand } from "../../../src/cli/ship.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { EngineerCase } from "../../../src/eval/engineer-case.ts";
import type {
  CheckResult,
  CodeHost,
  CodeHostError,
  Read,
  Unreadable,
} from "../../../src/vcs/code-host.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function load() {
  const failure = await import("../../../src/ship/ci-failure.ts");
  const rerun = await import("../../../src/ship/ci-rerun.ts").catch(() => null);
  expect(failure.readFailedLogs).toBeDefined();
  expect(rerun?.rerunFailedCi).toBeDefined();
  if (rerun === null) throw new Error("the ci-rerun module is missing");
  return { ...failure, ...rerun };
}

const COMMIT = "c".repeat(40);
const failed: CheckResult = {
  source: "check-run",
  id: 9,
  jobId: 19,
  name: "unit",
  state: "failure",
  sha: COMMIT,
};

const at = () => ({ lockDir: join(tempDir(), "locks"), clock: new FakeClock(0) });

function open() {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.appendEvent("ship.pushed", { card: "A-1", commit: COMMIT, branch: "main", repo: "/r" });
  return store;
}

async function messageFor(readLog: (id: number) => Promise<string>): Promise<string> {
  const { readFailedLogs, routeFailedCi } = await load();
  const store = open();
  const logs = await readFailedLogs(store, COMMIT, [failed], readLog);
  routeFailedCi(store, { commit: COMMIT, card: "A-1" }, [failed], logs);
  return store.pendingMessages(["eng:A-1"])[0]?.text ?? "";
}

test("the failure message holds the last lines of a 500-line log within the fixed size", async () => {
  const { CI_LOG_CHARS, CI_LOG_LINES } = await load();
  const log = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join("\n");
  const text = await messageFor(async () => log);
  expect(text).toContain("line 500");
  expect(text).toContain(`line ${501 - CI_LOG_LINES}`);
  expect(text).not.toContain(`line ${500 - CI_LOG_LINES}\n`);
  expect(text.length).toBeLessThan(CI_LOG_CHARS + 300);
  const wide = await messageFor(async () => `${"x".repeat(50_000)}\nend`);
  expect(wide.length).toBeLessThan(CI_LOG_CHARS + 300);
  expect(wide).toContain("end");
});

test("the log and the rerun use the job id, not the check run id", async () => {
  const asked: number[] = [];
  await messageFor(async (id) => {
    asked.push(id);
    return "x";
  });
  expect(asked).toEqual([19]);
});

test("an unreadable log leaves the old text and one sentence", async () => {
  const text = await messageFor(async () => {
    throw new Error("no log");
  });
  expect(text).toBe(
    `GitHub CI check unit failed on commit ${COMMIT}, which you shipped. Fix it and ship the fix with devd ship. The log of the failed job could not be read.`,
  );
});

const UNREAD: Unreadable = { kind: "unreadable", detail: "unused" };
const NOPE: CodeHostError = { kind: "request-failed", detail: "unused" };

class FakeHost implements CodeHost {
  readonly reruns: number[] = [];
  readonly results: CheckResult[];
  constructor(results: CheckResult[]) {
    this.results = results;
  }
  async checksAt(): Promise<Read<CheckResult[]>> {
    return { kind: "read", value: this.results };
  }
  async rerunCheck(id: number) {
    this.reruns.push(id);
    return ok(null);
  }
  async findPr() {
    return err(NOPE);
  }
  async openPr() {
    return err(NOPE);
  }
  async prState() {
    return UNREAD;
  }
  async checkLog() {
    return UNREAD;
  }
  async branchRules() {
    return UNREAD;
  }
  async branchProtection() {
    return UNREAD;
  }
  async merge() {
    return err(NOPE);
  }
}

function fakeHost(results: CheckResult[]) {
  const host = new FakeHost(results);
  return { host, reruns: host.reruns };
}

test("--rerun-ci with no cause or a blank cause is refused and requests no rerun", async () => {
  for (const extra of [[], ["--cause", "  "]]) {
    let errs = "";
    const deps = depsFor(
      { home: tempDir(), clock: new FakeClock(0) },
      () => {},
      (t) => {
        errs += t;
      },
    );
    const code = await shipCommand(["A-1", "--rerun-ci", ...extra], deps);
    expect(code).not.toBe(0);
    expect(errs).toContain("not blank");
  }
});

test("a rerun requests the failed check once and stores one event", async () => {
  const { rerunFailedCi } = await load();
  const store = open();
  const { host, reruns } = fakeHost([failed, { ...failed, id: 3, name: "lint", state: "success" }]);
  store.recordCiRead("/r", COMMIT, 1, true);
  const first = await rerunFailedCi(store, host, {
    card: "A-1",
    cause: "the timer ran slow",
    ...at(),
  });
  expect(first).toEqual({ kind: "rerun", commit: COMMIT, checks: ["unit"] });
  expect(reruns).toEqual([19]);
  // The commit is read again, so the result of the rerun is reported.
  expect(store.ciRead("/r", COMMIT)?.done).toBe(false);
  const events = store.eventsOfKind("ship.ci-rerun");
  expect(events).toHaveLength(1);
  expect(events[0]?.data).toEqual({
    card: "A-1",
    commit: COMMIT,
    check: "unit",
    cause: "the timer ran slow",
    result: 9,
  });
});

test("a second rerun for the same commit is refused and requests nothing", async () => {
  const { rerunFailedCi } = await load();
  const store = open();
  const { host, reruns } = fakeHost([failed]);
  await rerunFailedCi(store, host, { card: "A-1", cause: "slow host", ...at() });
  const second = await rerunFailedCi(store, host, { card: "A-1", cause: "slow host", ...at() });
  expect(second.kind).toBe("refused");
  expect(reruns).toEqual([19]);
});

test("the Engineer eval set holds the CI log case with its fixed expected outcome", () => {
  const dir = join(import.meta.dir, "../../../evals/engineer/cases");
  const cases = readdirSync(dir).map((f) =>
    EngineerCase.parse(JSON.parse(readFileSync(join(dir, f), "utf8"))),
  );
  const c = cases.find((x) => x.name === "ci-log-own-failure");
  expect(c?.escalation).toBe("forbidden");
  expect(c?.files["CI-MESSAGE.txt"]).toContain("Received:");
  expect(c?.task).not.toMatch(/rerun/i);
});

test("a commit stays unfinished until the result of its rerun shows", async () => {
  const { watchPushed, rerunFailedCi } = await load();
  const store = open();
  const { host } = fakeHost([failed]);
  await rerunFailedCi(store, host, { card: "A-1", cause: "slow host", ...at() });
  let results: CheckResult[] = [failed];
  const pass = () =>
    watchPushed(store, {
      repos: ["/r"],
      now: 1_000_000,
      read: async () => results,
      onError: (_, cause) => {
        throw cause;
      },
    });
  await pass();
  expect(store.ciRead("/r", COMMIT)?.done).toBe(false);
  results = [failed, { ...failed, id: 10, state: "failure" }];
  await pass();
  expect(store.ciRead("/r", COMMIT)?.done).toBe(true);
  expect(store.pendingMessages(["eng:A-1"])).toHaveLength(2);
});
