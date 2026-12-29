import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const IDLE: readonly Record<string, unknown>[] = [];

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const path = join(home, ".devd", "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/r", connection: "c" } },
      machines: {
        hq: { slots: 4 },
        w1: { slots: 1, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
      },
    }),
  );
  const clock = new FakeClock(NOW);
  const fake = new FakeTracker([
    { id: "s-back", name: "Backlog" },
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  const { factory } = fakeFactory({ c: fake });
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "em1",
    name: "em:em1",
    role: "em",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "em1",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  store.insertSession({
    session_id: "tl-p",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "tl-p",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  store.setIdleSince("tl-p", NOW - 120_000);
  async function set(value: string) {
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        K: "key",
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: "em1",
        DEVD_ROLE: "em",
      },
      cwd: "/nonexistent",
      out: () => undefined,
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const code = await main(["config", "set", "tick.groom_wakes_per_hour", value], deps);
    return { code, err };
  }
  const told: string[] = [];
  async function pass() {
    const { wakeIdleTl } = await import("../../../src/tick/tl-wake.ts");
    const config = loadConfig(path);
    if (!config.ok) throw new Error("config");
    const ctx: SlotCtx = {
      config: config.value,
      env: { HOME: home, K: "key" },
      tracker: factory,
      store,
      life: { clock },
      unlocked: <T>(body: () => Promise<T>) => body(),
      lockLost: null,
      seams: { spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      failed: false,
      tally: newTally(),
      tell: async (argv: readonly string[]) => {
        told.push(argv[2] ?? "");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    await wakeIdleTl(ctx, "p", IDLE);
  }
  return { fake, clock, set, pass, told, path };
}

describe("tick.groom_wakes_per_hour through the real CLI", () => {
  test("a set value limits the Backlog wake; a bad value changes nothing; 0 turns it off", async () => {
    const t = rig();
    for (const id of ["A-1", "A-2", "A-3"]) t.fake.put(id, "Backlog", id);
    expect((await t.set("1")).code).toBe(0);
    await t.pass();
    expect(t.told).toHaveLength(1);
    t.clock.advance(16 * MIN);
    await t.pass();
    expect(t.told).toHaveLength(1);

    const before = readFileSync(t.path, "utf8");
    for (const bad of ["-1", "1.5", '"two"']) {
      expect((await t.set(bad)).code).not.toBe(0);
      expect(readFileSync(t.path, "utf8")).toBe(before);
    }

    expect((await t.set("0")).code).toBe(0);
    t.clock.advance(61 * MIN);
    await t.pass();
    expect(t.told).toHaveLength(1);
  });
});
