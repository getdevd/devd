/** `session.resume` holds `by`, and each new session row stores one `session.start` with `by`. */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { type LifecycleDeps, resumeSessionLocked } from "../../../src/sessions/lifecycle.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { ID, world } from "../../helpers/launch-model.ts";
import { tempDir } from "../../helpers/tmp.ts";

const done = (stdout = ""): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    truncated: false,
    durationMs: 1,
  });

const LEAD = "11111111-1111-4111-8111-111111111111";

/** A gone TL row, a live EM row that can act as a lead, and the resume events of the store. */
async function resumeWorld() {
  const w = await world(undefined);
  const cwd = join(w.home, "wt");
  mkdirSync(cwd, { recursive: true });
  w.withStore((s) => {
    s.insertSession({
      session_id: ID,
      name: "tl:P",
      role: "tl",
      card_id: null,
      project: "P",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd,
      status: "gone",
      started_at: 1_000,
    });
    s.insertSession({
      session_id: LEAD,
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "em",
      cwd,
      status: "running",
      started_at: 1_000,
      secret_hash: hashSessionSecret("s"),
    });
  });
  const resumes = () => w.withStore((s) => s.eventsOfKind("session.resume").map((e) => e.data));
  const starts = () => w.withStore((s) => s.eventsOfKind("session.start").map((e) => e.data));
  const gone = () =>
    w.withStore((s) => {
      s.recordSessionExit(ID, "stop");
    });
  return { ...w, resumes, starts, gone };
}

describe("who resumed", () => {
  test("a resume from the owner's shell holds by owner", async () => {
    const w = await resumeWorld();
    expect((await w.cli(["resume", ID])).code).toBe(0);
    expect(w.resumes().map((r) => r.by)).toEqual(["owner"]);
  });

  test("a resume by a lead session holds the lead's session id", async () => {
    const w = await resumeWorld();
    const res = await w.cli(["resume", ID], "", {
      env: { DEVD_SESSION_ID: LEAD, DEVD_SESSION_SECRET: "s" },
    });
    expect(res.code).toBe(0);
    expect(w.resumes().map((r) => r.by)).toEqual([LEAD]);
  });

  test("a resume by the tick's wait rule holds by tick and the rule", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".claude"));
    const cwd = join(home, "wt");
    mkdirSync(cwd);
    const clock = new FakeClock(1_800_000_000_000);
    const opened = Store.open(join(home, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.insertSession({
      session_id: ID,
      name: "eng:C-1",
      role: "engineer",
      card_id: "C-1",
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd,
      status: "running",
      started_at: clock.now(),
    });
    store.recordSessionExit(ID, "stop");
    let launched = false;
    const exec = async (req: RunRequest) => {
      // The unit of a stopped row is not active until the resume launches it.
      if (req.cmd === "systemd-run") launched = true;
      return done(
        req.cmd === "claude"
          ? "1.0.0\n"
          : req.cmd === "systemctl"
            ? launched
              ? "active\n"
              : "inactive\n"
            : "",
      );
    };
    const runner = createClaudeRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir: join(home, "locks"),
      procDir: join(home, "proc"),
      model: "claude-opus-5-5",
      platform: "linux",
      env: { HOME: home, XDG_RUNTIME_DIR: "/run/user/1000" },
      sandbox: { passed: false },
      exec,
    });
    const deps: LifecycleDeps = {
      store,
      runner,
      runnerFor: () => runner,
      machines: {},
      clock,
      lockDir: join(home, "locks"),
      rolesDir: join(home, "roles"),
      git: async () => err("no git in this test"),
    };
    const res = await resumeSessionLocked(
      { session: ID, message: "wait ended", env: {}, exact: true, tickRule: "wait-resume" },
      deps,
    );
    expect(res.ok).toBe(true);
    expect(store.eventsOfKind("session.resume").map((e) => [e.data.by, e.data.rule])).toEqual([
      ["tick", "wait-resume"],
    ]);
    store.close();
  });
});

describe("who started", () => {
  test("a start by the owner's shell stores one session.start with by owner", async () => {
    const w = await world(undefined);
    expect((await w.cli(["spawn", "em"])).code).toBe(0);
    expect(w.withStore((s) => s.eventsOfKind("session.start").map((e) => e.data))).toEqual([
      { session: ID, role: "em", card: null, machine: "hq", verifier: false, by: "owner" },
    ]);
  });

  test("a start by the tick stores by tick with the rule, and the session does not inherit it", async () => {
    const w = await world(undefined);
    const res = await w.cli(["spawn", "tl", "--project", "P"], "", {
      env: { DEVD_TICK_RULE: "spawn" },
    });
    expect(res.code).toBe(0);
    expect(w.withStore((s) => s.eventsOfKind("session.start").map((e) => e.data))).toEqual([
      {
        session: ID,
        role: "tl",
        card: null,
        machine: "hq",
        verifier: false,
        by: "tick",
        rule: "spawn",
      },
    ]);
    const launched = w.launches.flatMap((l) => l.args).join(" ");
    expect(launched).not.toContain("DEVD_TICK_RULE");
  });

  test("a start by a lead session stores the lead's session id", async () => {
    const w = await world(undefined);
    w.withStore((s) =>
      s.insertSession({
        session_id: LEAD,
        name: "em",
        role: "em",
        card_id: null,
        project: null,
        machine: "hq",
        runtime: "claude",
        handle: "em",
        cwd: "/w",
        status: "running",
        started_at: 1_000,
        secret_hash: hashSessionSecret("s"),
      }),
    );
    const res = await w.cli(["spawn", "tl", "--project", "P"], "", {
      env: { DEVD_SESSION_ID: LEAD, DEVD_SESSION_SECRET: "s" },
    });
    expect(res.code).toBe(0);
    const starts = w.withStore((s) => s.eventsOfKind("session.start").map((e) => e.data.by));
    expect(starts.at(-1)).toBe(LEAD);
  });
});
