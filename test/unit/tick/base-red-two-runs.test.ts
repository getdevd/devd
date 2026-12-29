/** A red base needs two runs on the base that fail on the same named test file. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import {
  type BaseRedDeps,
  baseRedReply,
  type CheckRun,
  checkoutRunner,
  type Exec,
} from "../../../src/tick/base-red.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REPO = "git@example.invalid:o/app.git";
const B = "b".repeat(40);
const T = "test/t.test.ts";

function store(): Store {
  const opened = Store.open(join(tempDir("base-red-two-"), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

/** A runner that answers each call from `answers`, in order. */
function scripted(answers: CheckRun[]) {
  const calls: string[][] = [];
  const runner = async (_c: string, ids: readonly string[]): Promise<CheckRun> => {
    calls.push([...ids]);
    return answers.shift() ?? { kind: "none" };
  };
  return { runner, calls };
}

const depsOf = (s: Store, runner: BaseRedDeps["runner"]): BaseRedDeps => ({
  store: s,
  repo: REPO,
  runner,
  isAncestor: async () => true,
});
const ask = { base: B, failing: [T], evidence: "" };

test("fail then pass: no incident, one verify.flaky, the card's own failure", async () => {
  const s = store();
  const fake = scripted([
    { kind: "done", failed: [T], output: "/o/1.txt" },
    { kind: "done", failed: [], output: "/o/2.txt" },
  ]);
  const reply = await baseRedReply(depsOf(s, fake.runner), ask);
  expect(reply.red).toEqual([]);
  expect(reply.own).toEqual([T]);
  expect(s.openBaseRed(REPO)).toHaveLength(0);
  expect(s.baseCheck(REPO, B, T)).toBeNull();
  const flaky = s.eventsOfKind("verify.flaky");
  expect(flaky).toHaveLength(1);
  expect(flaky[0]?.data.file).toBe(T);
  expect(flaky[0]?.data.first).toBe("/o/1.txt");
  expect(flaky[0]?.data.second).toBe("/o/2.txt");
  expect(s.eventsOfKind("main.red")).toHaveLength(0);
  expect(s.messagesOf(["em"])).toHaveLength(1);
  // The same disagreement again adds no second event.
  await baseRedReply(
    depsOf(
      s,
      scripted([
        { kind: "done", failed: [T] },
        { kind: "done", failed: [] },
      ]).runner,
    ),
    ask,
  );
  expect(s.eventsOfKind("verify.flaky")).toHaveLength(1);
});

test("two named failures open one incident", async () => {
  const s = store();
  const fake = scripted([
    { kind: "done", failed: [T] },
    { kind: "done", failed: [T] },
  ]);
  const reply = await baseRedReply(depsOf(s, fake.runner), ask);
  expect(reply.red).toEqual([T]);
  expect(s.openBaseRed(REPO)).toHaveLength(1);
  expect(s.eventsOfKind("verify.flaky")).toHaveLength(0);
});

test("a non-zero exit with no named file stores nothing", async () => {
  const s = store();
  const exec: Exec = async (cmd, args) => {
    const out = (stdout: string, exitCode: number): RunOutput => ({
      pid: 1,
      exitCode,
      signal: null,
      timedOut: false,
      stdout,
      stderr: "",
      truncated: false,
      durationMs: 0,
    });
    if (cmd === "git" && args[0] === "ls-tree") return out(`${T}\n`, 0);
    if (cmd === "git") return out("", 0);
    return out("error: something broke\n", 1);
  };
  const runner = checkoutRunner({
    root: tempDir("base-red-root-"),
    testCmd: ["bun", "test"],
    exec,
    timeoutMs: 100,
    scratchEnv: { HOME: tempDir("base-red-env-") },
  });
  const reply = await baseRedReply(depsOf(s, runner), ask);
  expect(reply.red).toEqual([]);
  expect(s.baseCheck(REPO, B, T)).toBeNull();
  expect(s.openBaseRed(REPO)).toHaveLength(0);
});
