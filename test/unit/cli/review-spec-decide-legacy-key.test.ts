import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { bareIdCompat, setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { storeDraft } from "../../helpers/spec-draft.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const FAIL = "VERDICT: FAIL\n- [high] claim X is wrong\n";
const OPEN = "VERDICT: FAIL\n- [open E1] claim X is wrong\n";
const CRITERIA =
  "\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";
const TL = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s-tl" };
const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const linear = (workspace: string) => ({
  kind: "linear",
  workspace,
  team: "AGX",
  api_key_env: "KEY",
  states,
});

// The notice is stored by a build with the card keys off (a bare id), and read with them on.
let before = true;
beforeAll(() => {
  before = bareIdCompat();
  setBareIdCompat(true);
});
afterAll(() => setBareIdCompat(before));

function world(sessionProject: string) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      spec: { rounds: 2 },
      connections: { mine: linear("ws-one"), theirs: linear("ws-two") },
      projects: {
        mine: { repo: join(home, "a"), connection: "mine" },
        theirs: { repo: join(home, "b"), connection: "theirs" },
      },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const dir = checkoutDir();
  const replies = [FAIL, OPEN];
  const reviewer = new FakeSpecReviewer(() =>
    ok({ message: replies.shift() ?? "VERDICT: PASS\n", usage: USAGE }),
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, ...env },
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never starts a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never ships");
      },
      readStdin: async () => "",
    };
    return { code: await main(argv, deps), out, err };
  }
  const withStore = <T>(f: (s: Store) => T): T => {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  };
  withStore((s) =>
    s.insertSession({
      session_id: "s-tl",
      name: `tl:${sessionProject}`,
      role: "tl",
      card_id: null,
      project: sessionProject,
      machine: "m",
      runtime: "claude",
      handle: "s-tl",
      cwd: "/w",
      status: "running",
      started_at: 1,
    }),
  );
  let n = 0;
  const spec = (card: string) => {
    const path = join(dir, `d${++n}`);
    writeFileSync(path, `draft ${n}\n${CRITERIA}`);
    storeDraft(dbPath, card, path);
    return cli(["review", "spec", path, "--card", card], TL);
  };
  return { cli, spec, withStore };
}

describe("spec-decide with the full key of a card whose notice holds the bare id", () => {
  test("the key of the notice's own workspace finds it and records the decision", async () => {
    const t = world("mine");
    await t.spec("AGX-1697");
    await t.spec("AGX-1697");
    const [notice] = t.withStore((s) => s.eventsOfKind("spec.cap-noticed"));
    expect(notice?.data.card).toBe("AGX-1697");
    setBareIdCompat(false);
    try {
      const done = await t.cli(
        [
          "review",
          "spec-decide",
          "ws-one_AGX-1697",
          "--choice",
          "scope",
          "--reason",
          "fix findings",
        ],
        TL,
      );
      expect(done.err).toBe("");
      expect(done.code).toBe(0);
      const [decision] = t.withStore((s) => s.eventsOfKind("spec.decision"));
      expect(decision?.data).toMatchObject({
        card: "AGX-1697",
        notice: notice?.data.message,
        choice: "scope",
      });
    } finally {
      setBareIdCompat(true);
    }
  });

  test("the key of the other workspace does not take that notice", async () => {
    const t = world("mine");
    await t.spec("AGX-1697");
    await t.spec("AGX-1697");
    setBareIdCompat(false);
    try {
      const done = await t.cli(
        ["review", "spec-decide", "ws-two_AGX-1697", "--choice", "scope", "--reason", "x"],
        TL,
      );
      expect(done.err).toContain("no open spec-cap notice for ws-two_AGX-1697");
      expect(t.withStore((s) => s.eventsOfKind("spec.decision"))).toEqual([]);
    } finally {
      setBareIdCompat(true);
    }
  });

  test("a notice made with the keys on names the full key in its decide command", async () => {
    const t = world("mine");
    setBareIdCompat(false);
    try {
      await t.spec("ws-one_AGX-1697");
      await t.spec("ws-one_AGX-1697");
      const [notice] = t.withStore((s) => s.eventsOfKind("spec.cap-noticed"));
      const text = t.withStore((s) => s.getMessage(Number(notice?.data.message))?.text);
      expect(text).toContain("devd review spec-decide ws-one_AGX-1697 --choice");
      const done = await t.cli(
        [
          "review",
          "spec-decide",
          "ws-one_AGX-1697",
          "--choice",
          "scope",
          "--reason",
          "fix findings",
        ],
        TL,
      );
      expect(done.err).toBe("");
      expect(t.withStore((s) => s.eventsOfKind("spec.decision"))[0]?.data).toMatchObject({
        card: "ws-one_AGX-1697",
        notice: notice?.data.message,
      });
    } finally {
      setBareIdCompat(true);
    }
  });

  test("a newer bare-id notice of the other workspace is not taken", async () => {
    const t = world("mine");
    await t.spec("AGX-1697");
    await t.spec("AGX-1697");
    t.withStore((s) =>
      s.insertSession({
        session_id: "s-tl2",
        name: "tl:theirs",
        role: "tl",
        card_id: null,
        project: "theirs",
        machine: "m",
        runtime: "claude",
        handle: "s-tl2",
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
    const other = t.withStore((s) =>
      s.addDevdMessage({
        kind: "spec-cap-notice-lead",
        type: "message",
        from: "s-tl2",
        to: "tl:theirs",
        text: "AGX-1697: theirs",
      }),
    );
    t.withStore((s) =>
      s.appendEvent("spec.cap-noticed", {
        card: "AGX-1697",
        message: other,
        to: "tl:theirs",
        after_round: 2,
      }),
    );
    const mine = t.withStore((s) => s.eventsOfKind("spec.cap-noticed"))[0]?.data.message;
    setBareIdCompat(false);
    try {
      const done = await t.cli(
        ["review", "spec-decide", "ws-one_AGX-1697", "--choice", "scope", "--reason", "x"],
        TL,
      );
      expect(done.err).toBe("");
      const decisions = t.withStore((s) => s.eventsOfKind("spec.decision"));
      expect(decisions.map((d) => d.data.notice)).toEqual([mine]);
    } finally {
      setBareIdCompat(true);
    }
  });
});
