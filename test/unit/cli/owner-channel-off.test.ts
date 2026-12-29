import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const Line = z.object({
  kind: z.string(),
  stage: z.string().optional(),
  channel: z.string().optional(),
});
const NOW = 1_800_000_000_000;
const MIN = 60_000;
const REFUSAL = "owner_push.telegram_file: Telegram support was removed; delete this key";
const HQ_CONFIG = { claude_model: "claude-opus-5-5", machines: { hq: { slots: 4 } } };
const WORKER_CONFIG = {
  claude_model: "claude-opus-5-5",
  hq: { host: "hq.tail.net", user: "me", key: "~/.ssh/hq" },
};
const WITH_FILE = { owner_push: { telegram_file: "/tg.json" } };

/** A HOME with this config; `fetches` counts every fetch the command makes. */
function world(config: unknown) {
  const home = tempDir();
  mkdirSync(join(home, ".devd", "locks"), { recursive: true });
  writeClaudePlugins(home);
  if (config !== undefined)
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const state = { out: "", err: "", fetches: 0 };
  const never = (what: string) => () => {
    throw new Error(`${what} must not run`);
  };
  const exec = async (req: RunRequest): Promise<Result<RunOutput, RunError>> =>
    req.cmd === "ssh" && req.args?.some((a) => a.includes("hq-store"))
      ? ran(0, '{"ok":true,"value":{"session_id":null}}\n')
      : ran(0, "", req.cmd === "ssh" ? "devd-remote-started\n" : "");
  const deps: CliDeps = {
    clock: new FakeClock(NOW),
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out: (t) => {
      state.out += t;
    },
    err: (t) => {
      state.err += t;
    },
    which: (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c)),
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    codeHost: never("code host"),
    git: gitRunner,
    readStdin: async () => "",
    probe: fakeProbe(),
    version: TEST_VERSION,
    exec,
    ownerFetch: Object.assign(
      async () => {
        state.fetches++;
        throw new Error("no fetch is allowed");
      },
      { preconnect: () => {} },
    ),
  };
  return { home, state, deps };
}

describe("devd doctor without an owner channel", () => {
  test("a fresh HOME passes, prints no Telegram line and lists GCE and Tailscale as not set up", async () => {
    const w = world(undefined);
    expect(await doctorCommand([], w.deps)).toBe(0);
    expect(w.state.out).not.toMatch(/telegram/i);
    expect(w.state.out).toContain("ok   GCE: not set up\n");
    expect(w.state.out).toContain("ok   Tailscale: not set up\n");
  });

  test.each([
    ["an HQ config", HQ_CONFIG],
    ["a worker config", WORKER_CONFIG],
  ])("%s with no owner_push passes and prints no Telegram line", async (_name, config) => {
    const w = world(config);
    expect(await doctorCommand([], w.deps)).toBe(0);
    expect(w.state.out).not.toMatch(/telegram/i);
  });
});

describe("devd doctor with a config that cannot load", () => {
  test("exits non-zero with the error on stderr, and prints no report", async () => {
    const w = world({ review_tool: 5 });
    const code = await main(["doctor"], w.deps);
    expect(code).not.toBe(0);
    expect(w.state.err).toContain("review_tool");
    expect(w.state.out).toBe("");
  });
});

describe("owner_push.telegram_file is refused", () => {
  test.each([
    ["an HQ config", HQ_CONFIG],
    ["a worker config", WORKER_CONFIG],
  ])("%s: doctor and poll exit non-zero and print the refusal line", async (_name, config) => {
    for (const argv of [["doctor"], ["poll"]]) {
      const w = world({ ...config, ...WITH_FILE });
      const code = await main(argv, w.deps);
      expect(code).not.toBe(0);
      expect(w.state.err).toContain(REFUSAL);
    }
  });
});

describe("a poll pass with no owner_push", () => {
  test("runs the owner stages with channel off, makes no request, writes no push and leaves the ask open", async () => {
    const log = join(tempDir(), "devd.log");
    const w = world({ ...HQ_CONFIG, log_path: log });
    const dbPath = join(w.home, ".devd", "devd.db");
    const clock = new FakeClock(NOW);
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.insertSession({
      session_id: "em1",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "em1",
      cwd: w.home,
      status: "running",
      started_at: NOW - 1000,
    });
    store.insertSession({
      session_id: "eng1",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "eng1",
      cwd: w.home,
      status: "running",
      started_at: NOW - 1000,
    });
    store.recordSessionExit("eng1", "blocked");
    const ask = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "BLOCKED: A-1 go?",
    });
    // The ask was pushed an old time ago, so its reminder is due when the pass runs.
    store.appendEvent("owner.push", { message: ask, telegram: 900 });
    store.close();
    const later = new FakeClock(NOW + 3 * 60 * MIN);
    expect(await main(["poll"], { ...w.deps, clock: later })).toBeGreaterThanOrEqual(0);
    const lines = readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => Line.parse(JSON.parse(l)))
      .filter((r) => r.kind === "poll_stage");
    expect(
      lines
        .filter((r) => r.stage === "owner push" || r.stage === "owner reply")
        .map((r) => r.channel),
    ).toEqual(["off", "off"]);
    expect(lines.map((r) => r.stage)).toEqual(
      expect.arrayContaining(["owner push", "owner reply"]),
    );
    expect(w.state.fetches).toBe(0);
    const read = Store.open(dbPath, clock);
    if (!read.ok) throw new Error(read.error.kind);
    // Only the seeded push is there: the pass wrote no reminder row.
    expect(read.value.eventsOfKind("owner.push").map((e) => e.data)).toEqual([
      { message: ask, telegram: 900 },
    ]);
    expect(read.value.pendingMessages(["owner"]).map((m) => m.id)).toContain(ask);
    expect(read.value.messagesOf(["owner"]).filter((m) => m.reply_to === ask)).toEqual([]);
    read.value.close();
  });
});
