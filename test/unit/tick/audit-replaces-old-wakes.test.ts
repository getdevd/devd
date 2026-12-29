/** A tick pass sends neither the timed EM checklist wake nor the quiet-Engineer wake. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;

test("a running EM, a TL and a quiet Engineer for two hours get neither old message", async () => {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const rows: [string, string, "tl" | "em" | "engineer"][] = [
    ["tl-id", "tl:p", "tl"],
    ["em-id", "em", "em"],
    ["eng-id", "eng:A-1", "engineer"],
  ];
  for (const [id, name, role] of rows)
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project: role === "em" ? null : "p",
      machine: "hq",
      runtime: "fake",
      handle: name,
      cwd: "/w",
      status: "running",
      started_at: clock.now(),
    });
  const told: string[] = [];
  const quietEngineer = {
    card_id: "A-1",
    machine: "hq",
    state: "running",
    idle_s: 3_600,
    tool_running: false,
    attention: "none",
    unread_count: 0,
  };
  const reply = (stdout: string): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  class Quiet extends StubRunner {
    override async pane() {
      return ok("quiet");
    }
    override async idle() {
      return ok(0);
    }
  }
  const life: LifecycleDeps = {
    store,
    clock,
    runner: new Quiet(),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: dir },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => reply(JSON.stringify({ rows: [quietEngineer] })),
        raiseCap: async () => reply(""),
        spawn: async () => reply(""),
        worker: {
          live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 }),
          stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
        },
        tell: async (argv) => {
          told.push(argv.join("\n"));
          return reply("");
        },
      },
    },
  };
  for (let i = 0; i < 12; i++) {
    await tickPass(deps, { projects: { p: { repo: "/r/p" } } }, life, main);
    clock.advance(10 * MIN);
  }
  expect(store.eventsOfKind("tick.run").length).toBeGreaterThan(0);
  const everything = [
    ...told,
    ...store.messagesOf(["em", "owner", "tl:p", "em-id", "tl-id"]).map((m) => m.text),
  ];
  expect(everything.some((t) => t.includes("em-wake:"))).toBe(false);
  expect(everything.some((t) => t.includes("these Engineers need a check"))).toBe(false);
  store.close();
});
