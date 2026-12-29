import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { fakeProbe, TEST_VERSION } from "../../helpers/preflight.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";

const Json = z.object({
  sessions: z.array(
    z.object({
      name: z.string(),
      state: z.string(),
      exit_reason: z.string().nullable(),
      blocked_reason: z.string().nullable().optional(),
    }),
  ),
});

function setup() {
  const home = tempDir("devd-sessions-blocked-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-sonnet-5-5", projects: { p1: { repo: "/r/o/one" } } }),
  );
  const worktree = join(home, "wt");
  mkdirSync(worktree);
  const runner = new StubRunner();
  const { factory } = fakeFactory({});
  const dbPath = join(home, ".devd", "devd.db");
  const withStore = <T>(body: (s: Store) => T): T => {
    const opened = Store.open(dbPath, new FakeClock(2_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return body(opened.value);
    } finally {
      opened.value.close();
    }
  };
  withStore((s) =>
    insertOpen(s, {
      session_id: ID,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: ID,
      cwd: worktree,
      status: "running",
      started_at: 1_000,
    }),
  );
  runner.status_.set(ID, "running");
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      probe: fakeProbe(),
      version: TEST_VERSION,
      tracker: factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  const sessions = async () => Json.parse(JSON.parse((await cli(["sessions", "--json"])).out));
  return { runner, cli, sessions, withStore };
}

describe("devd sessions and a blocked session", () => {
  test("the table shows blocked, the JSON holds blocked_reason, and a poll does not resume it", async () => {
    const t = setup();
    const res = await t.cli([
      "stuck",
      "which greeting?",
      "--cause",
      "c",
      "--tried",
      "t",
      "--card",
      "A-1",
    ]);
    expect(res.code).toBe(0);

    const lines = (await t.cli(["sessions"])).out.split("\n");
    expect(lines[0]).toMatch(/^NAME\s+ROLE\s+STATE\s+REASON\s/);
    expect(lines[1]).toMatch(/^eng:A-1\s+engineer\s+gone\s+blocked\s/);
    expect((await t.sessions()).sessions).toMatchObject([
      {
        name: "eng:A-1",
        state: "gone",
        exit_reason: "blocked",
        blocked_reason: "which greeting? / Cause: c / Tried: t",
      },
    ]);

    for (let i = 0; i < 2; i++) {
      const polled = await t.cli(["poll"]);
      expect(polled).toMatchObject({ code: 0, err: "" });
    }
    expect(t.runner.resumes).toEqual([]);
    expect((await t.sessions()).sessions).toMatchObject([{ exit_reason: "blocked" }]);
  });

  test("a session that blocked, was resumed by hand for a message and then completed has no blocked_reason", async () => {
    const t = setup();
    expect(
      (await t.cli(["stuck", "which greeting?", "--cause", "c", "--tried", "t", "--card", "A-1"]))
        .code,
    ).toBe(0);
    expect((await t.sessions()).sessions).toMatchObject([
      { exit_reason: "blocked", blocked_reason: "which greeting? / Cause: c / Tried: t" },
    ]);

    const message = t.withStore((s) =>
      s.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tl:p1",
        to: "eng:A-1",
        text: "use hello",
      }),
    );
    expect((await t.cli(["sessions"])).code).toBe(0);
    expect(t.runner.resumes).toEqual([]);
    expect((await t.cli(["tick"])).code).toBe(0);
    expect(t.runner.resumes).toEqual([]);
    const hand = await t.cli(["resume", "eng:A-1", "--message", "continue"]);
    expect(hand.code).toBe(0);
    expect(t.runner.resumes).toEqual([ID]);
    // The resumed session acknowledges its message after reading its inbox.
    t.withStore((s) => s.ackMessages([message], ["eng:A-1"]));
    expect((await t.sessions()).sessions).toMatchObject([
      { state: "running", exit_reason: null, blocked_reason: null },
    ]);

    t.withStore((s) =>
      s.upsertCard({
        card_id: CardId.parse("A-1"),
        repo: "/r/o/one",
        card_class: null,
        spawn_time: 1_000,
        merge_time: 2_000,
        wall_time_ms: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
      }),
    );
    expect((await t.cli(["done", "--card", "A-1"])).code).toBe(0);
    const final = (await t.sessions()).sessions;
    expect(final).toMatchObject([{ state: "gone", exit_reason: "done", blocked_reason: null }]);
    expect(final[0]?.blocked_reason).toBeNull();
  });
});
