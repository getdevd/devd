import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { typeIntoRow } from "../../../src/cli/pane-typing.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { boxOf, EMPTY } from "../../helpers/pane-fixtures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const nothing = { exitCode: 0, stdout: "", stderr: "" };
const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};

test("an idle manager with two queued messages and no inbox waiter gets exactly one wake", async () => {
  const home = tempDir();
  const waitsDir = join(home, ".devd", "waits");
  mkdirSync(waitsDir, { recursive: true });
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  let box = "";
  const typed: string[] = [];
  const runner: SessionRunner = {
    start: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    idle: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
    resume: unexpected,
    stop: unexpected,
    status: async () => ok("running"),
    activity: async () => ok({ quiet_s: 0, tool_running: false }),
    pane: async () => ok(box === "" ? EMPTY : boxOf(box)),
    sendKeys: async (_ref, key) => {
      if (typeof key === "object") {
        box = key.text;
        typed.push(key.text);
      } else if (key === "Enter") box = "";
      return ok(undefined);
    },
  };
  const deps = depsFor(
    { home, clock, env: {} },
    () => {},
    () => {},
  );
  writeFileSync(join(home, ".devd", "config.json"), "{}");
  const configPath = join(home, "config.json");
  writeFileSync(configPath, JSON.stringify({ projects: { p: { repo: "/r/o/p" } } }));
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life: {
      store,
      runner,
      runnerFor: () => runner,
      machines: { hq: { slots: 4 } },
      clock,
      lockDir: join(home, "locks"),
      rolesDir: join(home, "roles"),
      ensure: async () => ({ ok: true, value: undefined }),
      waitsDir,
      typeInto: async (row, text, onSubmitted) => {
        const res = await typeIntoRow(deps, store, runner, row, [], [], text, onSubmitted);
        if (res === null) return null;
        return "refused" in res ? res.refused : `${res.failed.step}: ${res.failed.detail}`;
      },
    },
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({ ...nothing, stdout: JSON.stringify({ rows: [] }) }),
      raiseCap: async () => nothing,
      spawn: async () => nothing,
      worker: { live: unexpected, stopUnit: unexpected },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => nothing,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  store.insertSession({
    session_id: "tl1",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  store.setIdleSince("tl1", NOW - 120_000);
  const a = store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "tl:p",
    text: "one",
  });
  const b = store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "tl:p",
    text: "two",
  });
  // No waiter was started: the waits directory holds no lock file.
  expect(readdirSync(waitsDir)).toEqual([]);
  await tickProject("p", ctx, produceRules);
  await tickProject("p", ctx, produceRules);
  expect(typed).toHaveLength(1);
  expect(typed[0]).toContain("run devd inbox");
  // The pointer names the whole batch; `devd inbox` reads it.
  expect(typed[0]).toContain(`messages ${a}, ${b}`);
  expect(store.unackedMessages().map((m) => m.id)).toEqual([a, b]);
  // The wake text sends the manager to `devd inbox`: that call must hold both queued messages.
  let out = "";
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
  const cli: CliDeps = {
    clock,
    env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "tl1" },
    cwd: "/nonexistent",
    out: (s) => {
      out += s;
    },
    err: () => {},
    which: () => null,
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("runner"),
    git: gitRunner,
    codeHost: never("code host"),
    readStdin: async () => "",
  };
  expect(await main(["inbox"], cli)).toBe(0);
  expect(out).toContain("one");
  expect(out).toContain("two");
});
