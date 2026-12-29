/** One real tick pass: an In Review Engineer and a first-turn exit are not resumed; one line names the command. */

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { type SegmentMessage, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REVIEW = "00000000-0000-4000-8000-0000000000a1";
const FIRST = "00000000-0000-4000-8000-0000000000a2";
const COMMAND = "bun run build";
const T0 = 1_800_000_000_000;

/** The worker is the only stub: it reads the turns of the resumed session. */
class Worker extends StubRunner {
  async messages() {
    const turn = (id: string, calls: boolean, background: string | null) => ({
      id,
      model: "claude-opus-5-5",
      tool: "claude",
      cli_version: null,
      at: T0 + 90_000 + (calls ? 0 : 10_000),
      usage: { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 },
      calls_tool: calls,
      background,
    });
    const turns: SegmentMessage[] = [turn("m1", true, COMMAND), turn("m2", false, null)];
    return ok(turns);
  }
}

test("a pass resumes neither row and queues one line that names the command", async () => {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"));
  const path = join(dir, ".devd", "config.json");
  writeFileSync(
    path,
    JSON.stringify({ claude_model: "claude-opus-5-5", projects: { p: { repo: "/r/o/p" } } }),
  );
  const loaded = loadConfig(path);
  if (!loaded.ok) throw new Error("config");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new Worker();
  const add = (id: string, card: string, state: string) => {
    insertOpen(store, {
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: dir,
      status: "running",
      started_at: 1_000,
    });
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(card),
      title: "t",
      state_id: "s",
      state_name: state,
      url: "u",
      refreshed_at: 2,
    });
  };
  insertOpen(store, {
    session_id: "00000000-0000-4000-8000-0000000000a9",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "tl",
    cwd: dir,
    status: "running",
    started_at: 500,
  });
  runner.status_.set("00000000-0000-4000-8000-0000000000a9", "running");
  add(REVIEW, "A-1", "In Review");
  add(FIRST, "B-1", "In Progress");
  store.recordSessionExit(REVIEW, null);
  store.recordSessionExit(FIRST, null);
  clock.advance(60_000);
  store.markSessionResumed(FIRST);
  store.recordAutoResume(FIRST, "message");
  clock.advance(60_000);
  store.recordSessionExit(FIRST, null);
  clock.advance(60_000);
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
    refreshCard: async () => null,
  };
  const told: string[] = [];
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      // The production scan finds the gone rows in the real store.
      scan: async (project, exitAfter) => {
        let out = "";
        let errText = "";
        const deps: CliDeps = {
          clock,
          env: { HOME: dir },
          cwd: "/nonexistent",
          out: (t) => {
            out += t;
          },
          err: (t) => {
            errText += t;
          },
          which: () => null,
          tracker: () => {
            throw new Error("no tracker");
          },
          reviewer: () => {
            throw new Error("no reviewer");
          },
          verifyResults: storedVerifyResults,
          runner: () => runner,
          git: gitRunner,
          codeHost: () => {
            throw new Error("no code host");
          },
          readStdin: async () => "",
        };
        const exitCode = await main(
          [
            "scan",
            "--tl",
            project,
            "--json",
            ...(exitAfter === undefined ? [] : ["--exit-after", exitAfter]),
          ],
          deps,
        );
        return { exitCode, stdout: out, stderr: errText };
      },
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: ["tl"], afterTicks: 1 },
    tell: async (args, written) => {
      told.push(args.join(" "));
      written?.();
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  await tickProject("p", ctx, produceRules);
  expect(runner.resumes).toEqual([]);
  const notices = store.eventsOfKind("tick.notice").map((e) => String(e.data.text));
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain(COMMAND);
  expect(notices[0]).toContain("B-1");
  expect(store.eventsOfKind("resume.first-turn-exit")).toHaveLength(1);
});
