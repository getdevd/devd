import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import type { EndedPane, SessionError } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "00000000-0000-4000-8000-000000000001";
const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const SHA = "9b376b81".padEnd(40, "0");

/** A runner whose ended pane holds `output`; null: unreadable. `plain` gives it no `endedPane`. */
class PaneRunner extends StubRunner {
  output: string[] | null = null;
  code: number | null = 3;
  override async endedPane(): Promise<Result<EndedPane, SessionError>> {
    if (this.output === null) return err({ kind: "pane-failed", detail: "no server running" });
    return ok({ lines: this.output.slice(-200), dead: true, code: this.code });
  }
}

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line-${i + 1}`);

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: SID,
    cwd: home,
    status: "running",
    started_at: NOW - 10_000,
  });
  const runner = new PaneRunner();
  runner.status_.set(SID, "stopped");
  const logger = new MemoryLogger(clock);
  const dir = join(home, ".devd", "ended-panes");
  const files = () => (existsSync(dir) ? readdirSync(dir) : []);
  const saved = () => {
    const name = files().find((n) => n.startsWith(SID));
    return name === undefined ? "no saved file" : readFileSync(join(dir, name), "utf8");
  };
  const rows = () => store.listSessions();
  return { home, clock, store, runner, logger, dir, files, saved, rows, env: { HOME: home } };
}

async function gone(w: ReturnType<typeof world>) {
  const mod = await import("../../../src/sessions/gone-check.ts").catch(() => null);
  expect(mod?.markGone).toBeDefined();
  const deps = { runner: w.runner, clock: w.clock, logger: w.logger, store: w.store, env: w.env };
  await mod?.markGone(w.rows(), { ...deps, skipDoneCleanup: true }, "test");
}

/** Runs the real claude runner against a fake tmux that answers the two reads of an ended pane. */
async function endedPaneOf(meta: string, capture: string, lines = 200) {
  const calls: string[][] = [];
  const clock = new FakeClock(NOW);
  const runner = createClaudeRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    model: "m",
    env: {},
    exec: async (req) => {
      const args = req.args ?? [];
      calls.push([...args]);
      const stdout = args.includes("display-message") ? meta : capture;
      return ok({
        exitCode: 0,
        stdout,
        stderr: "",
        timedOut: false,
        pid: 1,
        signal: null,
        truncated: false,
        durationMs: 0,
      });
    },
  });
  const res = await runner.endedPane?.(
    { sessionId: SID, name: "eng:A-1", runtime: "claude", handle: "h" },
    lines,
  );
  return { res, calls };
}

describe("the ended pane of the claude runner", () => {
  test("keeps blank output lines, cuts the notice and reads rows down to the cursor", async () => {
    // 38 output rows, the notice on row 38, the cursor on row 39: rows 0 to 38 hold output.
    const { res, calls } = await endedPaneOf(
      "1|3|214|39|0\n",
      "a\n\nb\n\nPane is dead (status 3, Thu)\n",
    );
    expect(res?.ok && res.value).toEqual({ lines: ["a", "", "b", ""], dead: true, code: 3 });
    const capture = calls.find((c) => c.includes("capture-pane")) ?? [];
    expect(capture.slice(capture.indexOf("-S"))).toEqual(["-S", "-214", "-E", "38"]);
  });

  test("keeps the dead flag when a signal left no exit status", async () => {
    const { res } = await endedPaneOf("1||0|2|0\n", "x\nPane is dead (signal 9, Thu)\n");
    expect(res?.ok && res.value).toEqual({ lines: ["x"], dead: true, code: null });
  });
});

describe("the pane saved when a session ends", () => {
  test("a gone session keeps exactly the last 200 lines and the exit status", async () => {
    const w = world();
    w.runner.output = numbered(300);
    await gone(w);
    expect(w.store.getSession(SID)?.status).toBe("gone");
    const want = Array.from({ length: 200 }, (_, i) => `line-${i + 101}`);
    expect(w.saved()).toBe(`${want.join("\n")}\nexit status 3\n`);
  });

  test("an unreadable pane still ends the session, warns once and says so in the file", async () => {
    const w = world();
    await gone(w);
    expect(w.store.getSession(SID)?.status).toBe("gone");
    const warns = w.logger.lines.filter((l) => l.kind === "message" && l.level === "warn");
    expect(warns.filter((l) => JSON.stringify(l).includes("pane not saved"))).toHaveLength(1);
    expect(w.saved()).toContain("pane not readable");
  });

  test("a pane read that throws still ends the session and leaves the unreadable file", async () => {
    const w = world();
    w.runner.endedPane = async () => {
      throw new Error("ssh closed");
    };
    await gone(w);
    expect(w.store.getSession(SID)?.status).toBe("gone");
    expect(w.saved()).toContain("pane not readable: ssh closed");
    expect(w.logger.lines.filter((l) => JSON.stringify(l).includes("pane not saved"))).toHaveLength(
      1,
    );
  });

  test("a runner with no ended-pane read gets its capture cut at the trailing blank lines", async () => {
    const w = world();
    class Plain extends StubRunner {
      constructor() {
        super();
        // Hides the stub's own method: this runner has no ended-pane read.
        Object.defineProperty(this, "endedPane", { value: undefined });
      }
      override async pane(): Promise<Result<string, SessionError>> {
        return ok("a\nb\n\nc\n\n\n");
      }
    }
    const mod = await import("../../../src/sessions/ended-pane.ts").catch(() => null);
    const row = w.rows()[0];
    if (row === undefined) throw new Error("no row");
    await mod?.captureEndedPane(row, new Plain(), { clock: w.clock, logger: w.logger, env: w.env });
    expect(w.saved()).toBe("a\nb\n\nc\nexit status unknown\n");
  });

  test("a machine that cannot be read gets one warning and the unreadable file", async () => {
    const w = world();
    const mod = await import("../../../src/sessions/ended-pane.ts").catch(() => null);
    expect(mod?.captureEndedPane).toBeDefined();
    const row = w.rows()[0];
    if (row === undefined) throw new Error("no row");
    await mod?.captureEndedPane(row, null, { clock: w.clock, logger: w.logger, env: w.env });
    expect(w.saved()).toContain("pane not readable");
    expect(w.logger.lines.filter((l) => JSON.stringify(l).includes("pane not saved"))).toHaveLength(
      1,
    );
  });

  test("the file is private and a file older than 7 days goes at the next capture", async () => {
    const w = world();
    mkdirSync(w.dir, { recursive: true });
    const old = join(w.dir, "old.txt");
    const fresh = join(w.dir, "fresh.txt");
    writeFileSync(old, "x");
    writeFileSync(fresh, "y");
    utimesSync(old, new Date(NOW - 8 * DAY), new Date(NOW - 8 * DAY));
    utimesSync(fresh, new Date(NOW - 6 * DAY), new Date(NOW - 6 * DAY));
    w.runner.output = numbered(300);
    await gone(w);
    const names = w.files();
    expect(names).not.toContain("old.txt");
    expect(names).toContain("fresh.txt");
    const mine = names.find((n) => n.startsWith(SID));
    expect(statSync(join(w.dir, mine ?? "none")).mode & 0o777).toBe(0o600);
  });

  test("an exit recorded by devd done keeps the pane and devd pane prints it", async () => {
    const w = world();
    w.runner.output = numbered(300);
    const done = await import("../../../src/sessions/done.ts").catch(() => null);
    expect(done?.doneCard).toBeDefined();
    w.store.upsertCard({
      card_id: CardId.parse("A-1"),
      repo: "r",
      card_class: null,
      spawn_time: 1,
      merge_time: 1_000,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    w.store.recordLanding(CardId.parse("A-1"), SHA);
    w.store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: SHA,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "ok" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
    const res = await done?.doneCard(
      { card: LinearId.parse("A-1"), blocked: null, env: {} },
      {
        store: w.store,
        runner: w.runner,
        clock: w.clock,
        lockDir: w.home,
        rolesDir: w.home,
        git: gitRunner({ clock: w.clock, logger: w.logger, env: {} }),
        env: w.env,
        logger: w.logger,
      },
    );
    expect(res?.ok).toBe(true);
    expect(w.store.getSession(SID)?.status).toBe("gone");
    const want = Array.from({ length: 200 }, (_, i) => `line-${i + 101}`);
    const text = `${want.join("\n")}\nexit status 3\n`;
    expect(w.saved()).toBe(text);
    w.store.close();

    let out = "";
    const cli: CliDeps = {
      clock: w.clock,
      env: w.env,
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => w.runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
    };
    expect(await main(["pane", SID], cli)).toBe(0);
    expect(out).toBe(text);
  });
});
