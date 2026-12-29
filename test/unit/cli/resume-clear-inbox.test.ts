import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { err, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe, TEST_VERSION } from "../../helpers/preflight.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const DAY = 24 * 60 * 60 * 1000;
const NOW = 10 * DAY;

/** Records what the store held for the session when `resume` was called. */
class WatchingRunner extends StubRunner {
  seen: number[][] = [];
  fail = false;
  readonly peek: () => number[];
  constructor(peek: () => number[]) {
    super();
    this.peek = peek;
  }
  override async resume(s: SessionRef): Promise<Result<void, SessionError>> {
    this.seen.push(this.peek());
    if (this.fail) return err({ kind: "resume-failed", detail: "tmux said no" });
    return super.resume(s);
  }
}

function setup(opts: { worktree?: boolean } = {}) {
  const home = tempDir("devd-resume-clear-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-sonnet-5-5", projects: { p: { repo: "/r/o/one" } } }),
  );
  const worktree = join(home, "wt");
  if (opts.worktree !== false) mkdirSync(worktree);
  const clock = new FakeClock(NOW);
  const dbPath = join(home, ".devd", "devd.db");
  const withStore = <T>(body: (s: Store) => T): T => {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return body(opened.value);
    } finally {
      opened.value.close();
    }
  };
  withStore((s) =>
    s.insertSession({
      session_id: ID,
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: ID,
      cwd: worktree,
      status: "gone",
      started_at: 1_000,
    }),
  );
  const pending = () => withStore((s) => s.pendingMessages(["tl:p", ID]).map((m) => m.id));
  const runner = new WatchingRunner(pending);
  const { factory } = fakeFactory({});
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...env },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      probe: fakeProbe(),
      version: TEST_VERSION,
      tracker: factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: () => {
        throw new Error("not used");
      },
      runner: () => runner,
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }
  // Three pending messages (one old), an acked one, an expired tell and one to another role.
  const ids = withStore((s) => {
    const first = s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "tl:p",
      text: "stale exit",
    });
    const acked = s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "tl:p",
      text: "read",
    });
    s.ackMessages([acked], ["tl:p"]);
    clock.advance(DAY + 1);
    const second = s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: ID,
      text: "q?",
    });
    clock.advance(1_000);
    const m4 = s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "tl:p",
      text: "the M4 list",
    });
    const other = s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "tl:q",
      text: "not yours",
    });
    return { first, acked, second, m4, other };
  });
  return { runner, cli, withStore, pending, ids, clock };
}

describe("devd resume --clear-inbox", () => {
  test("acks all but the kept ids before the runner resumes, then prints the summary", async () => {
    const t = setup();
    // `first` is hidden by the 24 h expiry; the other two are pending.
    expect(t.pending()).toEqual([t.ids.second, t.ids.m4]);
    const before = t.withStore((s) => s.messagesOf(["tl:p", ID]));
    const res = await t.cli(["resume", "tl:p", "--clear-inbox", "--keep", `${t.ids.m4}`]);
    const oldest = before.find((m) => m.id === t.ids.second)?.created_at ?? 0;
    expect(res).toEqual({
      code: 0,
      err: "",
      out: `hq/tl:p\ncleared 1 message(s), oldest ${new Date(oldest).toISOString()}, kept ${t.ids.m4}\n`,
    });
    expect(t.runner.seen).toEqual([[t.ids.m4]]);
    expect(t.pending()).toEqual([t.ids.m4]);
    const after = t.withStore((s) => s.messagesOf(["tl:p", ID, "tl:q"]));
    expect(after).toHaveLength(before.length + 1);
    const get = (id: number) => after.find((m) => m.id === id);
    expect(get(t.ids.second)?.acked_at).toBe(t.clock.now());
    expect(get(t.ids.first)?.acked_at).toBeNull();
    expect(get(t.ids.other)?.acked_at).toBeNull();
    expect(get(t.ids.m4)).toEqual(before.find((m) => m.id === t.ids.m4));
    expect(t.withStore((s) => s.getSession(ID)?.status)).toBe("running");
  });

  test("with no pending messages it prints cleared 0 message(s), oldest none, kept none", async () => {
    const t = setup();
    t.withStore((s) => s.ackMessages([t.ids.second, t.ids.m4], ["tl:p", ID]));
    const res = await t.cli(["resume", "tl:p", "--clear-inbox"]);
    expect(res).toEqual({
      code: 0,
      err: "",
      out: "hq/tl:p\ncleared 0 message(s), oldest none, kept none\n",
    });
  });

  test("two kept ids print space separated", async () => {
    const t = setup();
    const res = await t.cli([
      "resume",
      "tl:p",
      "--clear-inbox",
      "--keep",
      `${t.ids.second},${t.ids.m4}`,
    ]);
    expect(res.out).toMatch(
      new RegExp(
        `^hq/tl:p\ncleared 0 message\\(s\\), oldest none, kept ${t.ids.second} ${t.ids.m4}\n$`,
      ),
    );
  });

  test("a keep id that is not pending refuses before any ack or resume", async () => {
    const t = setup();
    for (const bad of [t.ids.first, t.ids.acked, t.ids.other, 9999]) {
      const res = await t.cli(["resume", "tl:p", "--clear-inbox", "--keep", `${t.ids.m4},${bad}`]);
      expect(res.code).toBe(1);
      expect(res.err).toContain(`--keep ${bad} is not a pending message of tl:p`);
      expect(res.out).toBe("");
    }
    expect(t.runner.seen).toEqual([]);
    expect(t.pending()).toEqual([t.ids.second, t.ids.m4]);
    expect(t.withStore((s) => s.eventsOfKind("inbox.cleared"))).toEqual([]);
    expect(t.withStore((s) => s.getSession(ID)?.status)).toBe("gone");
  });

  test("a refusal from resumable acks nothing", async () => {
    const t = setup({ worktree: false });
    const res = await t.cli(["resume", "tl:p", "--clear-inbox"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("worktree");
    expect((await t.cli(["resume", "tl:nope", "--clear-inbox"])).code).toBe(1);
    expect(t.pending()).toEqual([t.ids.second, t.ids.m4]);
    expect(t.withStore((s) => s.eventsOfKind("inbox.cleared", "inbox.clear-undone"))).toEqual([]);
  });

  test("a runner failure restores exactly the ids this call acked and stores inbox.clear-undone", async () => {
    const t = setup();
    t.withStore((s) => s.ackMessages([t.ids.second], ["tl:p", ID]));
    t.runner.fail = true;
    const res = await t.cli(["resume", "tl:p", "--clear-inbox"]);
    expect(res.code).toBe(1);
    expect(t.runner.seen).toEqual([[]]);
    // `second` was acked before this call and stays acked; `m4` is pending again.
    expect(t.pending()).toEqual([t.ids.m4]);
    expect(t.withStore((s) => s.getMessage(t.ids.second)?.acked_at)).not.toBeNull();
    expect(t.withStore((s) => s.eventsOfKind("inbox.clear-undone"))[0]?.data).toMatchObject({
      count: 1,
      ids: [t.ids.m4],
    });
    expect(t.withStore((s) => s.getSession(ID)?.status)).toBe("gone");
  });

  test("a runner failure after a clear that acked nothing still stores inbox.clear-undone", async () => {
    const t = setup();
    t.runner.fail = true;
    const keep = `${t.ids.second},${t.ids.m4}`;
    const res = await t.cli(["resume", "tl:p", "--clear-inbox", "--keep", keep]);
    expect(res.code).toBe(1);
    expect(t.pending()).toEqual([t.ids.second, t.ids.m4]);
    expect(t.withStore((s) => s.eventsOfKind("inbox.clear-undone"))[0]?.data).toMatchObject({
      count: 0,
      ids: [],
    });
  });

  test("--keep without --clear-inbox and a bad --keep are usage errors", async () => {
    const t = setup();
    for (const argv of [
      ["resume", "tl:p", "--keep", "7"],
      ["resume", "tl:p", "--clear-inbox", "--keep", "abc"],
      ["resume", "tl:p", "--clear-inbox", "--keep", "7,"],
      ["resume", "tl:p", "--clear-inbox", "--keep", "0"],
    ]) {
      const res = await t.cli(argv);
      expect(res.code).toBe(2);
      expect(res.err).toContain("usage: devd resume");
      expect(res.err).toContain("--clear-inbox");
      expect(res.err).toContain("--keep");
    }
    expect(t.runner.seen).toEqual([]);
    expect(t.pending()).toEqual([t.ids.second, t.ids.m4]);
  });

  test("without --clear-inbox nothing is acked and only the address line prints", async () => {
    const t = setup();
    const res = await t.cli(["resume", "tl:p"]);
    expect(res).toEqual({ code: 0, err: "", out: "hq/tl:p\n" });
    expect(t.runner.seen).toEqual([[t.ids.second, t.ids.m4]]);
    expect(t.pending()).toEqual([t.ids.second, t.ids.m4]);
    expect(t.withStore((s) => s.eventsOfKind("inbox.cleared"))).toEqual([]);
  });

  test("the help text names both flags", async () => {
    const t = setup();
    const res = await t.cli(["help"]);
    const out = res.out + res.err;
    expect(out).toMatch(/resume .*--clear-inbox/s);
    expect(out).toContain("--keep");
  });
});

const ENGINEER = "00000000-0000-4000-8000-000000000002";
function engineer(t: ReturnType<typeof setup>, status: "gone" | "running" = "gone") {
  t.withStore((s) => {
    s.insertSession({
      session_id: ENGINEER,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: ENGINEER,
      cwd: tempDir(),
      status,
      started_at: NOW,
    });
    s.recordLanding(CardId.parse("A-1"), "a".repeat(40));
    s.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      title: "t",
      state_id: "r",
      state_name: "In Review",
      url: "",
      refreshed_at: NOW,
    });
  });
}

test("CLI resume refuses landed In Review and requires a current reasoned override", async () => {
  const t = setup();
  engineer(t);
  const refused = await t.cli(["resume", "eng:A-1"]);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("In Review after landing");
  expect(t.runner.resumes).toHaveLength(0);
  expect((await t.cli(["resume", "eng:A-1", "--override"])).code).toBe(2);
  const resumed = await t.cli(["resume", "eng:A-1", "--override", "--reason", "r"]);
  expect(resumed.code).toBe(0);
  expect(t.runner.resumes).toEqual([ENGINEER]);
  t.withStore((s) => {
    const override = s.eventsOfKind("card.override").at(-1);
    expect(override?.data).toMatchObject({ action: "resume", reason: "r", actor: "cli" });
    expect(s.eventsOfKind("session.resume").at(-1)?.data.override).toBe(override?.id);
  });
});

test("TL stop needs a reason and records it; outside stop retains the ordinary command", async () => {
  const t = setup();
  engineer(t, "running");
  const caller = "00000000-0000-4000-8000-000000000003";
  t.withStore((s) => {
    s.insertSession({
      session_id: caller,
      name: "tl:q",
      role: "tl",
      card_id: null,
      project: "q",
      machine: "hq",
      runtime: "fake",
      handle: caller,
      cwd: tempDir(),
      status: "running",
      started_at: NOW,
    });
    s.setSessionSecretHash(caller, hashSessionSecret("secret"));
  });
  const env = { DEVD_SESSION_ID: caller, DEVD_SESSION_SECRET: "secret" };
  const refused = await t.cli(["stop", "eng:A-1"], env);
  expect(refused.code).toBe(2);
  expect(refused.err).toContain("must give --reason");
  expect(t.runner.stops).toHaveLength(0);
  expect((await t.cli(["stop", "eng:A-1", "--reason", "r"], env)).code).toBe(0);
  t.withStore((s) =>
    expect(s.eventsOfKind("session.stop-reason").at(-1)?.data).toMatchObject({
      session: ENGINEER,
      actor: caller,
      reason: "r",
    }),
  );
  const outside = setup();
  engineer(outside, "running");
  expect((await outside.cli(["stop", "eng:A-1"])).code).toBe(0);
});
