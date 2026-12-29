import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const ok: CommandResult = { exitCode: 0, stdout: "", stderr: "" };

const machine = (host: string) => ({
  slots: 1,
  ssh: { host, user: "u", key: "/k" },
  repos: { p: [`/${host}/p`] },
});

function engineer(store: Store, id: string, card: string, host: string, status: "running") {
  store.insertSession({
    session_id: id,
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project: "p",
    machine: host,
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status,
    started_at: NOW,
  });
}

describe("tick pass wake order", () => {
  test("names the card that stopped later, then the other, then none", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "linear.key"), "key\n");
    const config: Config = {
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
      machines: { hq: { slots: 4 }, w1: machine("w1"), w2: machine("w2") },
    };
    const clock = new FakeClock(NOW);
    const opened = Store.open(join(dir, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const fake = new FakeTracker([
      { id: "s-todo", name: "Todo" },
      { id: "s-progress", name: "In Progress" },
      { id: "s-review", name: "In Review" },
      { id: "s-done", name: "Done", type: "completed" },
    ]);
    fake.put("A-1", "In Progress", "earlier");
    fake.put("A-2", "In Progress", "later");
    engineer(store, "e1", "A-1", "w1", "running");
    clock.advance(1000);
    store.recordSessionExit("e1", "stop");
    engineer(store, "e2", "A-2", "w2", "running");
    clock.advance(1000);
    store.recordSessionExit("e2", "stop");
    store.insertSession({
      session_id: "tl-1x",
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: NOW,
    });
    store.setIdleSince("tl-1x", NOW - 100_000);
    const home = join(dir, ".devd");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, claude_model: "m" }));
    const rows = JSON.stringify({
      rows: [
        {
          session_id: "tl-1x",
          name: "tl:p",
          state: "waiting-in-hook",
          attention: "quiet",
          idle_s: 100,
          tool_running: false,
          card_id: null,
          machine: "hq",
        },
      ],
    });
    const sent: string[][] = [];
    const deps: CliDeps = {
      clock,
      env: { HOME: dir, K: "key" },
      cwd: dir,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: fakeFactory({ c: fake }).factory,
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => new StubRunner(),
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
      tick: {
        seams: {
          scan: async () => ({ exitCode: 0, stdout: rows, stderr: "" }),
          tell: async (argv) => {
            sent.push([...argv]);
            return ok;
          },
          raiseCap: async () => ok,
          spawn: async () => ok,
          worker: {
            live: async () => ({
              ok: true,
              value: {
                result: "ok",
                sessions: [],
                foreign: [],
                load1: 0,
                cores: 1,
                box: { n: 0, cap: 99 },
              },
            }),
            stopUnit: async () => ({ ok: true, value: { result: "stopped", session_id: "s" } }),
          },
        },
      },
    };
    const life: LifecycleDeps = {
      store,
      clock,
      runner: new StubRunner(),
      lockDir: join(home, "locks"),
      rolesDir: join(dir, "roles"),
    };
    await tickPass(deps, config, life, main);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.[2]).toContain("A-2");
    expect(sent[0]?.[2]).toContain("w2");
    await tickPass(deps, config, life, main);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.[2]).toContain("A-1");
    expect(sent[1]?.[2]).toContain("w1");
    await tickPass(deps, config, life, main);
    expect(sent).toHaveLength(2);
  });
});
