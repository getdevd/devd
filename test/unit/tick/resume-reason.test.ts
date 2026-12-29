import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionRunner } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Fails a resume with a two-line detail: a progress line, then the final status. */
class Runner implements SessionRunner {
  async resume() {
    const failed: SessionError = {
      kind: "resume-failed",
      detail: "starting machine box1\nboom last",
    };
    return err(failed);
  }
  pane = async (): Promise<never> => {
    throw new Error("unexpected call");
  };
  activity = this.pane;
  start = this.pane;
  stop = this.pane;
  status = this.pane;
  usage = this.pane;
  buckets = this.pane;
  idle = this.pane;
  machineSessions = this.pane;
  outsideWork = this.pane;
  detach = this.pane;
  once = this.pane;
  sendKeys = this.pane;
}

describe("the reason of a failed resume in the rules step", () => {
  test("a two-line failure reports its last line", async () => {
    const START = 1_800_000_000_000;
    const { produceRules } = await import("../../../src/tick/rules.ts");
    const clock = new FakeClock(START);
    const opened = Store.open(join(tempDir(), "d.db"), clock);
    if (!opened.ok) throw new Error("store");
    const store = opened.value;
    const runner = new Runner();
    const cfg = join(tempDir(), "config.json");
    writeFileSync(cfg, JSON.stringify({ projects: { p: { repo: "/r/o/p" } } }));
    const loaded = loadConfig(cfg);
    if (!loaded.ok) throw new Error("config");
    const id = "00000000-0000-4000-8000-0000000000d1";
    insertOpen(store, {
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: START,
    });
    store.recordSessionExit(id, null);
    store.appendEvent("ship.call", {
      card: "A-1",
      outcome: "refused",
      reason: "rebase-conflict: x",
    });
    store.appendEvent("card.blocked", { card: "A-1", session: id, reason: "why" });
    const life: LifecycleDeps = {
      store,
      runner,
      runnerFor: () => runner,
      machines: { hq: { slots: 4 } },
      clock,
      lockDir: join(tempDir(), "locks"),
      rolesDir: tempDir(),
      ensure: async () => ({ ok: true, value: undefined }),
    };
    const rows = [{ card_id: "A-1", machine: "hq", attention: "blocked", blocked_reason: "why" }];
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
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows }), stderr: "" }),
        raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        worker: { live: runner.pane, stopUnit: runner.pane },
      },
      escalation: { to: [], afterTicks: 1 },
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
    await produceRules("p", ctx);
    const errors = store.eventsOfKind("tick.error").map((e) => JSON.stringify(e.data));
    expect(errors.some((e) => e.includes("resume refused:") && e.includes("boom last"))).toBe(true);
    expect(errors.some((e) => e.includes("starting machine"))).toBe(false);
  });
});
