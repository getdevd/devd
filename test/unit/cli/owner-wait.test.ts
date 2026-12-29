import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { fakeProbe, TEST_VERSION } from "../../helpers/preflight.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";

const Json = z.object({
  sessions: z.array(z.object({ name: z.string(), owner_wait: z.string().nullable().optional() })),
});

function setup() {
  const home = tempDir("devd-owner-wait-");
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

const TEXT = `BLOCKED: ${"x".repeat(80)}`;

/** An owner message that names a card, sent 90 minutes before the test clock. */
function ownerMessage(s: Store, card: string | undefined, text = TEXT) {
  return s.addMessage({
    kind: "session-tell",
    type: "message",
    from: "em",
    to: "owner",
    text,
    card_id: card,
  });
}

describe("a session whose card waits on an open owner message", () => {
  test("tell owner takes --card and stores it; without --card it is still accepted", async () => {
    const t = setup();
    const withCard = await t.cli([
      "tell",
      "owner",
      "BLOCKED: need a key",
      "--class",
      "BLOCKED",
      "--owner-must-clear",
      "--card",
      "A-1",
    ]);
    const without = await t.cli([
      "tell",
      "owner",
      "BLOCKED: other key",
      "--class",
      "BLOCKED",
      "--owner-must-clear",
    ]);
    expect([withCard.code, without.code]).toEqual([0, 0]);
    const rows = t.withStore((s) => s.messagesOf(["owner"]).filter((m) => m.type === "message"));
    expect(rows.map((m) => [m.text, m.card_id])).toEqual([
      ["BLOCKED: need a key", "A-1"],
      ["BLOCKED: other key", null],
    ]);
  });

  test("devd sessions and devd pane show the wait, and not after the message is acked", async () => {
    const t = setup();
    const id = t.withStore((s) => ownerMessage(s, "A-1"));
    const want = `waiting on owner: ${TEXT.slice(0, 60)}, 0m`;
    expect((await t.sessions()).sessions).toEqual([{ name: "eng:A-1", owner_wait: want }]);
    expect((await t.cli(["sessions"])).out).toContain(`eng:A-1 ${want}`);
    expect((await t.cli(["pane", "eng:A-1"])).out).toContain(want);

    t.withStore((s) => s.ackMessages([id], ["owner"]));
    expect((await t.sessions()).sessions).toEqual([{ name: "eng:A-1", owner_wait: null }]);
    expect((await t.cli(["sessions"])).out).not.toContain("waiting on owner");
    expect((await t.cli(["pane", "eng:A-1"])).out).not.toContain("waiting on owner");
  });

  test("a message for another card does not show on this card's session", async () => {
    const t = setup();
    t.withStore((s) => ownerMessage(s, "B-2"));
    expect((await t.sessions()).sessions).toEqual([{ name: "eng:A-1", owner_wait: null }]);
  });

  test("messages --open-owner lists open messages with card and held sessions, oldest first", async () => {
    const t = setup();
    t.withStore((s) => {
      ownerMessage(s, "A-1", "BLOCKED: first");
      ownerMessage(s, undefined, "BLOCKED: no card");
      ownerMessage(s, "B-2", "BLOCKED: second");
    });
    const res = await t.cli(["messages", "--open-owner"]);
    expect(res.code).toBe(0);
    const lines = res.out.trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/card A-1 .*holds up: eng:A-1 .*BLOCKED: first/);
    expect(lines[1]).toMatch(/card - .*holds up: - .*BLOCKED: no card/);
    expect(lines[2]).toMatch(/card B-2 .*holds up: - .*BLOCKED: second/);
  });

  test("an owner ask that is answered and closed shows no wait in sessions or pane", async () => {
    const t = setup();
    t.withStore((s) => {
      const ask = s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "em",
        to: "owner",
        text: "BLOCKED: q",
        card_id: "A-1",
      });
      s.addMessage({
        kind: "session-answer",
        type: "message",
        from: "owner",
        to: "em",
        text: "yes",
        reply_to: ask,
      });
    });
    t.withStore((s) => expect(s.closeAsks()).toBe(1));
    expect((await t.sessions()).sessions).toEqual([{ name: "eng:A-1", owner_wait: null }]);
    expect((await t.cli(["pane", "eng:A-1"])).out).not.toContain("waiting on owner");
    expect((await t.cli(["messages", "--open-owner"])).out).toBe("no open owner messages\n");
  });

  test("a multi-line message shows its first 60 characters on one line", async () => {
    const t = setup();
    t.withStore((s) => ownerMessage(s, "A-1", "BLOCKED:\nneed a key\nfor staging"));
    expect((await t.sessions()).sessions).toEqual([
      { name: "eng:A-1", owner_wait: "waiting on owner: BLOCKED: need a key for staging, 0m" },
    ]);
  });
});
