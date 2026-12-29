import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const RULE = "─".repeat(40);
const PANE = `⏺ Committed. Next: devd verify.\n\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts`;
const none = { exitCode: 0, stdout: "", stderr: "" };

let shown = PANE;
class PaneRunner extends StubRunner {
  override async activity() {
    return ok({ quiet_s: 600, tool_running: false });
  }
  override async pane() {
    return ok(shown);
  }
}

describe("waiting Engineer wake through the tick", () => {
  test("two stored nudges then an idle stop through the real tick", async () => {
    await run(PANE);
  });

  test("two nudges then an idle stop when the pane shows no report", async () => {
    await run("");
  });
});

async function run(pane: string) {
  {
    shown = pane;
    const dir = tempDir();
    const clock = new FakeClock(NOW);
    const opened = Store.open(join(dir, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const session = (id: string, name: string, role: "em" | "engineer", card: string | null) =>
      store.insertSession({
        session_id: id,
        name,
        role,
        card_id: card,
        project: role === "em" ? null : "p",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/r",
        status: "running",
        started_at: NOW,
      });
    session("em1", "em", "em", null);
    session("e1", "eng:A-1", "engineer", "A-1");
    store.setIdleSince("e1", NOW);
    const home = join(dir, ".devd");
    mkdirSync(home, { recursive: true });
    const path = join(home, "config.json");
    writeFileSync(
      path,
      JSON.stringify({
        projects: { p: { repo: "/r" } },
        machines: { hq: { slots: 4 } },
        tick: { waiting_wake_min: 5 },
        watchdog: { idle_minutes: 0 },
        claude_model: "m",
      }),
    );
    const loaded = loadConfig(path);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const config = loaded.value;
    const runner = new PaneRunner();
    runner.status_.set("e1", "running");
    const deps: CliDeps = {
      clock,
      env: { HOME: dir },
      cwd: dir,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: fakeFactory({}).factory,
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
      tick: {
        seams: {
          scan: async () => ({ ...none, stdout: JSON.stringify({ rows: [] }) }),
          tell: async () => none,
          raiseCap: async () => none,
          spawn: async () => none,
          worker: {
            live: async () => ({
              ok: true,
              value: { result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 },
            }),
            stopUnit: async () => ({ ok: true, value: { result: "stopped", session_id: "s" } }),
          },
        },
      },
    };
    const life: LifecycleDeps = {
      store,
      clock,
      runner,
      lockDir: join(home, "locks"),
      rolesDir: join(dir, "roles"),
    };
    const waits = () => store.messagesOf(["em"]).filter((m) => m.text.includes("HQ verify"));
    for (let i = 0; i <= 15; i++) {
      await tickPass(deps, config, life, main);
      if (i === 4) expect(waits()).toHaveLength(0);
      if (i === 5 || i === 10) {
        expect(waits()).toHaveLength(0);
        const pending = store.pendingMessages(["eng:A-1", "e1"]);
        expect(pending).toHaveLength(1);
        expect(pending[0]?.text).toContain("Card A-1 is not finished");
        const count = i / 5;
        expect(store.getSession("e1")?.nudges_in_attempt).toBe(count);
        const events = store.sessionEvents("e1").filter((e) => e.kind === "session.nudged");
        expect(events).toHaveLength(count);
        expect(events.at(-1)?.data).toEqual({
          session: "e1",
          card: "A-1",
          count,
          message: pending[0]?.id ?? null,
        });
        // A repeat while the reminder is pending cannot queue another message.
        await tickPass(deps, config, life, main);
        expect(store.pendingMessages(["eng:A-1", "e1"]).map((m) => m.id)).toEqual(
          pending.map((m) => m.id),
        );
        expect(
          store.ackMessages(
            pending.map((m) => m.id),
            ["eng:A-1", "e1"],
          ).ok,
        ).toBe(true);
        store.setIdleSince("e1", clock.now());
      }
      clock.advance(60_000);
    }
    expect(store.pendingMessages(["eng:A-1", "e1"])).toHaveLength(0);
    expect(store.sessionEvents("e1").filter((e) => e.kind === "session.nudged")).toHaveLength(2);
    expect(store.getSession("e1")).toMatchObject({
      status: "gone",
      exit_reason: "idle",
      nudges_in_attempt: 2,
    });
    const asks = store
      .messagesOf(["tl:p"])
      .filter(
        (m) =>
          m.type === "ask" &&
          m.to_addr === "tl:p" &&
          m.text.includes("stopped idle after 2 nudges"),
      );
    expect(asks).toHaveLength(1);
  }
}
