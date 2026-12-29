import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Result } from "../../../src/core/result.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { routedTransport } from "../../helpers/fake-worker.ts";
import { fakeProbe, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const OLD_KEYS = [
  "name",
  "state",
  "exit_reason",
  "address",
  "session_id",
  "role",
  "card_id",
  "project",
  "machine",
  "cwd",
  "started_at",
  "resumed_at",
  "tokens",
];

/** A fake runner whose transcripts have the ages a test sets. */
class IdleRunner extends FakeSessionRunner {
  readonly idles = new Map<string, number>();
  readonly idleCalls: string[] = [];
  readonly idleFails = new Set<string>();

  override async idle(session: SessionRef): Promise<Result<number | null, SessionError>> {
    this.idleCalls.push(session.sessionId);
    if (this.idleFails.has(session.sessionId))
      return err({ kind: "idle-failed", detail: "the transcript cannot be read now" });
    return ok(this.idles.get(session.sessionId) ?? null);
  }
}

function id(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

/** What a worker on a remote machine answers to each verb, by verb name. */
type Remote = Record<string, (stdin: { session_id: string }) => string>;

function setup(remote?: Remote) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const machines = {
    hq: { slots: 4 },
    box2: { slots: 4, ssh: { host: "vm-2", user: "dev", key: "/k" } },
  };
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      projects: {},
      ...(remote === undefined ? {} : { machines }),
    }),
  );
  const asked: string[] = [];
  const transport = routedTransport((call) => {
    const verbName = call.argv[2] ?? "";
    asked.push(`${call.machine} ${verbName}`);
    // The worker's list is the record of its units: an ended unit is absent from it.
    const live = () =>
      JSON.stringify({ result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 });
    const answer =
      remote?.[verbName] ?? (verbName === "live" && remote !== undefined ? live : undefined);
    if (answer === undefined) return err({ kind: "invalid-request", detail: `no ${verbName}` });
    return ran(0, `${answer(JSON.parse(call.opts.stdin ?? "{}"))}\n`);
  });
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new IdleRunner(async () => ({ code: 0, out: "", err: "" }));
  function add(n: number, machine = "hq") {
    store.insertSession({
      session_id: id(n),
      name: `tl:p${n}`,
      role: "tl",
      card_id: null,
      project: `p${n}`,
      machine,
      runtime: "fake",
      handle: id(n),
      cwd: home,
      status: "running",
      started_at: clock.now(),
    });
  }
  async function sessions(...flags: string[]) {
    let out = "";
    let errText = "";
    const never = (what: string) => () => {
      throw new Error(`devd sessions never reaches ${what}`);
    };
    const deps: CliDeps = {
      clock,
      cwd: home,
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      runner: runner.factory(),
      transport,
      git: gitRunner,
      which: whichAll,
      probe: fakeProbe(),
      tracker: never("a tracker"),
      reviewer: never("a reviewer"),
      verifyResults: storedVerifyResults,
      codeHost: never("a code host"),
      readStdin: async () => "",
      out: (t: string) => {
        out += t;
      },
      err: (t: string) => {
        errText += t;
      },
    };
    const code = await main(["sessions", ...flags], deps);
    return { code, out, err: errText };
  }
  return { runner, store, add, sessions, clock, asked };
}

describe("devd sessions idle time", () => {
  test("the IDLE cell is seconds to 99, then minutes, then hours, else a dash", async () => {
    const t = setup();
    const ages = [5, 99, 100, 3600];
    ages.forEach((age, i) => {
      t.add(i + 1);
      t.runner.idles.set(id(i + 1), age);
    });
    t.add(5);
    const cells = (await t.sessions()).out
      .trim()
      .split("\n")
      .slice(1)
      .map((l) => l.split(/\s+/).at(-5));
    expect(cells).toEqual(["5s", "99s", "1m", "1h", "-"]);
  });

  test("a session is quiet from exactly QUIET_AFTER_S", async () => {
    const t = setup();
    for (const n of [1, 2, 3, 4]) t.add(n);
    t.runner.idles.set(id(1), 60);
    t.runner.idles.set(id(2), 179);
    t.runner.idles.set(id(3), 180);
    t.runner.idles.set(id(4), 181);
    const json = JSON.parse((await t.sessions("--json")).out).sessions;
    const got = json.map((r: { idle_s: number; quiet: boolean; state: string }) => [
      r.idle_s,
      r.quiet,
      r.state,
    ]);
    expect(got).toEqual([
      [60, false, "running"],
      [179, false, "running"],
      [180, true, "running"],
      [181, true, "running"],
    ]);
    const table = (await t.sessions()).out;
    expect(table.split("\n")[0]).toMatch(
      /^NAME\s+ROLE\s+STATE\s+REASON\s+MACHINE\s+IDLE\s+TOOL\s+TOKENS\s+CACHE\s+SESSION$/,
    );
    expect(table.match(/running \(quiet\)/g)).toHaveLength(2);
    expect(table).toMatch(/tl:p1\s+tl\s+running\s+-\s+hq\s+60s/);
  });

  test("no transcript and a gone row have idle_s null and are not quiet", async () => {
    const t = setup();
    t.add(1); // running, no transcript
    t.add(2); // will be gone
    t.runner.idles.set(id(2), 900);
    t.store.recordAutoResume(id(2), "crash"); // a second crash is not resumed
    t.store.recordSessionExit(id(2), null);
    const json = JSON.parse((await t.sessions("--json")).out).sessions;
    for (const r of json) expect([r.idle_s, r.quiet]).toEqual([null, false]);
    expect(t.runner.idleCalls).not.toContain(id(2));
  });

  test("a failed read gives null and a warning; --json keeps every old key", async () => {
    const t = setup();
    t.add(1);
    t.runner.idleFails.add(id(1));
    const res = await t.sessions("--json");
    const row = JSON.parse(res.out).sessions[0];
    expect(res.err).toContain(
      "devd sessions: warning: tl:p1: could not read how long the session has been quiet",
    );
    expect(row.idle_s).toBeNull();
    expect(row.quiet).toBe(false);
    for (const k of OLD_KEYS) expect(row).toHaveProperty(k);
    expect(Object.keys(row).sort()).toEqual(
      [
        ...OLD_KEYS,
        "idle_s",
        "idle",
        "tester",
        "quiet",
        "tool_running",
        "blocked_reason",
        "owner_wait",
        "superseded",
        "stop_actor",
        "stop_reason",
        "launch_model",
        "auto_resumes",
        "wait",
      ].sort(),
    );
  });
});

describe("devd sessions tool_running", () => {
  const toolCell = (out: string) => out.trim().split("\n")[1]?.split(/\s+/).at(-4);

  test("is true or false from the pane reading, as yes or no in the table", async () => {
    const t = setup();
    t.add(1);
    const cases: [boolean, string][] = [
      [true, "yes"],
      [false, "no"],
    ];
    for (const [reading, cell] of cases) {
      t.runner.paneReading = { quiet_s: 10, tool_running: reading };
      expect(JSON.parse((await t.sessions("--json")).out).sessions[0].tool_running).toBe(reading);
      expect(toolCell((await t.sessions()).out)).toBe(cell);
    }
  });

  test("is null, a dash in the table, when the process list could not be read", async () => {
    const t = setup();
    t.add(1);
    t.runner.paneReading = { quiet_s: 10, tool_running: null };
    expect(JSON.parse((await t.sessions("--json")).out).sessions[0].tool_running).toBeNull();
    expect(toolCell((await t.sessions()).out)).toBe("-");
  });

  test("a failed pane reading gives null and a warning", async () => {
    const t = setup();
    t.add(1);
    t.runner.paneReading = "fails";
    const res = await t.sessions("--json");
    expect(JSON.parse(res.out).sessions[0].tool_running).toBeNull();
    expect(res.err).toContain("devd sessions: warning: tl:p1: could not read how long");
  });

  test("a gone row has tool_running null and is not read", async () => {
    const t = setup();
    t.add(1);
    t.store.recordAutoResume(id(1), "crash"); // a second crash is not resumed
    t.store.recordSessionExit(id(1), null);
    t.runner.paneReading = "fails";
    const res = await t.sessions("--json");
    expect(JSON.parse(res.out).sessions[0].tool_running).toBeNull();
    expect(res.err).toBe("");
  });

  test("a remote row's reading is asked of its worker", async () => {
    const t = setup({
      status: () => status(1),
      usage: () => okReply(1, { usage: null }),
      idle: () => okReply(1, { idle_s: 90 }),
      activity: () => okReply(1, { quiet_s: 90, tool_running: true }),
    });
    t.add(1, "box2");
    t.runner.paneReading = { quiet_s: 0, tool_running: false };
    const row = JSON.parse((await t.sessions("--json")).out).sessions[0];
    expect(row.tool_running).toBe(true);
    expect(t.asked).toContain("box2 activity");
  });
});

const TOKENS = {
  input_tokens: 1,
  cache_read_tokens: 2,
  cache_creation_tokens: 3,
  output_tokens: 4,
};
const okReply = (n: number, extra: object) =>
  JSON.stringify({ result: "ok", session_id: id(n), ...extra });
const status = (n: number) =>
  JSON.stringify({
    result: "running",
    session_id: id(n),
    name: `tl:p${n}`,
    handle: "h",
    cwd: "/w",
  });

describe("devd sessions on a remote row", () => {
  test("a remote row's usage is stored and printed", async () => {
    const t = setup({ status: () => status(1), usage: () => okReply(1, { usage: TOKENS }) });
    t.add(1, "box2");
    const row = JSON.parse((await t.sessions("--json")).out).sessions[0];
    expect(row.tokens).toEqual({
      input: 1,
      cache_read: 2,
      cache_creation: 3,
      output: 4,
      total: 10,
    });
    expect(t.store.getSession(id(1))?.output_tokens).toBe(4);
  });

  test("a remote row that went gone is read once for its final usage", async () => {
    const stopped = (r: { session_id: string }) =>
      JSON.stringify({
        result: "stopped",
        session_id: r.session_id,
        name: "n",
        handle: "h",
        cwd: "/w",
      });
    const t = setup({
      status: stopped,
      usage: () => okReply(1, { usage: TOKENS }),
      messages: (r) => JSON.stringify({ result: "ok", session_id: r.session_id, messages: [] }),
    });
    t.add(1, "box2");
    t.store.recordAutoResume(id(1), "crash"); // a second crash is not resumed
    await t.sessions();
    expect(t.store.getSession(id(1))?.status).toBe("gone");
    expect(t.store.getSession(id(1))?.final_usage_at).not.toBeNull();
    expect(t.store.getSession(id(1))?.output_tokens).toBe(4);
    const reads = () => t.asked.filter((a) => a === "box2 usage").length;
    expect(reads()).toBe(1);
    await t.sessions();
    expect(reads()).toBe(1);
  });

  test("a remote row's idle time is asked of its worker, never of the local runner", async () => {
    const t = setup({
      status: () => status(1),
      usage: () => okReply(1, { usage: null }),
      idle: () => okReply(1, { idle_s: 90 }),
    });
    t.add(1, "box2");
    const res = await t.sessions();
    expect(res.out).toMatch(/tl:p1\s+tl\s+running\s+-\s+box2\s+90s/);
    expect(t.asked).toContain("box2 idle");
    expect(t.runner.idleCalls).toEqual([]);
  });

  test("a null idle_s prints a dash in the table and null in the JSON", async () => {
    const t = setup({
      status: () => status(1),
      usage: () => okReply(1, { usage: null }),
      idle: () => okReply(1, { idle_s: null }),
    });
    t.add(1, "box2");
    const row = JSON.parse((await t.sessions("--json")).out).sessions[0];
    expect([row.idle_s, row.quiet]).toEqual([null, false]);
    // The table cells after the machine are IDLE and TOKENS: both are a dash.
    expect((await t.sessions()).out).toMatch(/tl:p1\s+tl\s+running\s+-\s+box2\s+-\s+-\s/);
  });

  test("a worker error warns for that row, and the other rows still print", async () => {
    const t = setup({
      status: () => status(2),
      usage: () => okReply(2, { usage: null }),
      idle: () => JSON.stringify({ result: "failed", reason: "boom" }),
    });
    t.add(1); // local
    t.add(2, "box2"); // remote
    t.runner.idles.set(id(1), 7);
    const res = await t.sessions("--json");
    const rows = JSON.parse(res.out).sessions;
    expect(rows.map((r: { idle_s: number | null }) => r.idle_s)).toEqual([7, null]);
    expect(res.err).toContain("devd sessions: warning: box2/tl:p2: could not read how long");
    expect(res.err).toContain("boom");
  });

  test("a local row still asks the local runner", async () => {
    const t = setup({ status: () => status(2), usage: () => okReply(2, { usage: null }) });
    t.add(1);
    t.runner.idles.set(id(1), 5);
    await t.sessions();
    expect(t.runner.idleCalls).toEqual([id(1)]);
    expect(t.asked).toEqual([]);
  });
});
