import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { meetOwnerNeed, unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gapStep } from "../../../src/tick/gap.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const sessions: [string, "em" | "engineer"][] = [
    ["em1", "em"],
    ["eng1", "engineer"],
  ];
  for (const [id, role] of sessions) {
    opened.value.insertSession({
      session_id: id,
      name: id,
      role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
    });
  }
  opened.value.close();
  const { factory } = fakeFactory({ one: new FakeTracker([]) });
  const cli = async (argv: string[], env: Record<string, string> = {}) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...env },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    return { code: await main(argv, deps), out, err };
  };
  let uids = 0;
  /** Stores an owner prompt of session em1 now and returns its id. */
  const prompt = (session = "em1") => {
    const o = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!o.ok) throw new Error("store");
    try {
      clock.advance(1);
      const r = o.value.recordOwnerPrompt(
        {
          uid: `u${++uids}`,
          session_id: session,
          role: "em",
          project: "",
          card_id: null,
          text: "yes",
        },
        () => ({ capture: true, retention_days: 90 }),
      );
      if (r.prompt_id === undefined) throw new Error("no prompt");
      return r.prompt_id;
    } finally {
      o.value.close();
    }
  };
  /** An answer of the EM session with a fresh owner prompt behind it. */
  const answer = (argv: string[]) =>
    cli([...argv, "--owner-prompt", String(prompt())], {
      DEVD_SESSION_ID: "em1",
      DEVD_SESSION_SECRET: "s",
    });
  return { cli, home, clock, prompt, answer };
}

const EM = { DEVD_SESSION_ID: "em1", DEVD_SESSION_SECRET: "s" };
const ENG = { DEVD_SESSION_ID: "eng1", DEVD_SESSION_SECRET: "s" };

function events(home: string, kind: string) {
  const o = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
  if (!o.ok) throw new Error("store");
  try {
    return o.value.eventsOfKind(kind);
  } finally {
    o.value.close();
  }
}

describe("devd owner-need add and its cause", () => {
  test("is refused without a kind, with a wrong kind, without a resource or with a bad name, and stores nothing", async () => {
    const { cli, home } = setup();
    await cli(["gap", "resource", "add", "credential", "staging-key"]);
    const base = ["owner-need", "add", "A-1", "a key", "--env", "GAP_TEST_KEY"];
    const bad: [string[], string][] = [
      [["--resource", "staging-key"], "--kind is required"],
      [["--kind", "token", "--resource", "staging-key"], "not one of credential"],
      [["--kind", "credential"], "--resource is required"],
      [["--kind", "credential", "--resource", "staging key"], "lower case words joined by hyphens"],
      [["--kind", "credential", "--resource", "Staging-Key"], "lower case words joined by hyphens"],
    ];
    for (const [flags, why] of bad) {
      const r = await cli([...base, ...flags]);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain(why);
    }
    expect(events(home, "owner_need.added")).toHaveLength(0);
  });

  test("accepts only a listed name, and the refusal prints the listed names", async () => {
    const { cli, home } = setup();
    const add = [
      "owner-need",
      "add",
      "A-1",
      "a key",
      "--env",
      "GAP_TEST_KEY",
      "--env",
      "GAP_TEST_KEY",
      "--kind",
      "credential",
    ];
    const first = await cli([...add, "--resource", "staging-key"]);
    expect(first.code).not.toBe(0);
    expect(first.err).toContain("listed: none");
    expect(events(home, "owner_need.added")).toHaveLength(0);
    await cli(["gap", "resource", "add", "credential", "other-key"]);
    const listed = await cli(["gap", "resource", "add", "credential", "staging-key"]);
    expect(listed.out).toContain("credential names: other-key");
    const second = await cli([...add, "--resource", "staging-key"]);
    expect(second.code).toBe(0);
    const stored = events(home, "owner_need.added");
    expect(stored[0]?.data).toMatchObject({ kind: "credential", resource: "staging-key" });
    const unlisted = await cli([...add, "--resource", "nope"]);
    expect(unlisted.err).toContain("listed: other-key, staging-key");
  });
});

describe("devd gap", () => {
  async function reportedGap() {
    const t = setup();
    await t.cli(["gap", "resource", "add", "credential", "key"]);
    for (const card of ["A-1", "B-1"])
      await t.cli([
        "owner-need",
        "add",
        card,
        `key for ${card}`,
        "--env",
        "GAP_TEST_KEY",
        "--kind",
        "credential",
        "--resource",
        "key",
      ]);
    const o = Store.open(join(t.home, ".devd", "devd.db"), t.clock);
    if (!o.ok) throw new Error("store");
    o.value.saveGap({
      project: "",
      cause_kind: "credential",
      resource: "key",
      state: "reported",
      cards: ["A-1", "B-1"],
      count_at_report: 2,
      waiting_at: null,
      landed_at: null,
    });
    o.value.close();
    return t;
  }

  test("approve and decline are for the EM and the owner, approve tells the EM once, fix stores one card for each approval", async () => {
    const { cli, home, answer } = await reportedGap();
    expect((await cli(["gap", "approve", "1"], ENG)).code).not.toBe(0);
    expect((await answer(["gap", "decline", "1"])).code).not.toBe(0);
    expect((await cli(["gap", "fix", "1", "F-1"], EM)).code).not.toBe(0);
    const approve = await answer(["gap", "approve", "1"]);
    expect(approve.code).toBe(0);
    expect((await answer(["gap", "approve", "1"])).code).not.toBe(0);
    const o = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
    if (!o.ok) throw new Error("store");
    const tells = o.value.messagesOf(["em"]).filter((m) => m.from_addr === "tick");
    o.value.close();
    expect(tells).toHaveLength(1);
    expect(tells[0]?.text).toContain("gap 1");
    expect(tells[0]?.text).toContain("A-1, B-1");
    expect(tells[0]?.text).toContain("store the secret");
    expect((await cli(["gap", "fix", "1", "F-1"], EM)).code).toBe(0);
    expect((await cli(["gap", "fix", "1", "F-2"], EM)).code).not.toBe(0);
    const list = await cli(["gap", "list"]);
    expect(list.out).toContain("1\tapproved\t\tcredential\tkey\tA-1,B-1\tF-1");
  });

  test("decline stores the reason", async () => {
    const { cli, home, answer } = await reportedGap();
    expect((await answer(["gap", "decline", "1", "--reason", "not now"])).code).toBe(0);
    expect((await cli(["gap", "list"])).out).toContain("declined");
    const o = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
    if (!o.ok) throw new Error("store");
    const change = o.value.gapChanges(1).at(-1);
    o.value.close();
    expect(change?.detail).toMatchObject({
      answer: "decline",
      reason: "not now",
      cards: ["A-1", "B-1"],
      owner_prompt: expect.any(Number),
    });
  });

  test("an EM session needs an owner prompt of its own that is newer than the latest report", async () => {
    const { cli, home, clock, prompt } = await reportedGap();
    const withStore = <T>(fn: (s: Store) => T): T => {
      const o = Store.open(join(home, ".devd", "devd.db"), clock);
      if (!o.ok) throw new Error("store");
      try {
        return fn(o.value);
      } finally {
        o.value.close();
      }
    };
    const old = prompt();
    clock.advance(10);
    withStore((s) => s.addGapChange(1, "report", "devd", {}));
    const other = prompt("eng1");
    const none = await cli(["gap", "approve", "1"], EM);
    expect(none.code).not.toBe(0);
    expect(none.err).toContain("--owner-prompt");
    for (const id of [old, other, 999]) {
      const r = await cli(["gap", "approve", "1", "--owner-prompt", String(id)], EM);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("--owner-prompt");
    }
    expect(withStore((s) => s.listGaps()[0]?.state)).toBe("reported");
    expect(
      withStore((s) => s.messagesOf(["em"]).filter((m) => m.from_addr === "tick")),
    ).toHaveLength(0);
    const fresh = prompt();
    const ok = await cli(["gap", "approve", "1", "--owner-prompt", String(fresh)], EM);
    expect(ok.code).toBe(0);
    expect(withStore((s) => s.gapChanges(1).at(-1)?.detail.owner_prompt)).toBe(fresh);
  });

  test("one owner prompt answers one gap only", async () => {
    const { cli, home, clock, prompt } = await reportedGap();
    const o = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!o.ok) throw new Error("store");
    o.value.saveGap({
      project: "",
      cause_kind: "credential",
      resource: "other-key",
      state: "reported",
      cards: ["C-1", "D-1"],
      count_at_report: 2,
      waiting_at: null,
      landed_at: null,
    });
    o.value.close();
    const id = prompt();
    expect((await cli(["gap", "approve", "1", "--owner-prompt", String(id)], EM)).code).toBe(0);
    for (const argv of [
      ["gap", "approve", "2"],
      ["gap", "decline", "2", "--reason", "no"],
    ]) {
      const r = await cli([...argv, "--owner-prompt", String(id)], EM);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("already answers gap 1");
    }
    const check = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!check.ok) throw new Error("store");
    expect(check.value.listGaps().find((g) => g.id === 2)?.state).toBe("reported");
    check.value.close();
    const fresh = prompt();
    expect((await cli(["gap", "approve", "2", "--owner-prompt", String(fresh)], EM)).code).toBe(0);
  });

  test("a fix card of an earlier approval is refused for a later approval", async () => {
    const { cli, answer, home, clock } = await reportedGap();
    await answer(["gap", "approve", "1"]);
    expect((await cli(["gap", "fix", "1", "F-1"], EM)).code).toBe(0);
    const o = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!o.ok) throw new Error("store");
    const gap = o.value.listGaps()[0];
    if (gap === undefined) throw new Error("no gap");
    o.value.saveGap({ ...gap, state: "reopened" });
    o.value.close();
    await answer(["gap", "approve", "1"]);
    const again = await cli(["gap", "fix", "1", "F-1"], EM);
    expect(again.code).not.toBe(0);
    expect(again.err).toContain("earlier approval");
    expect((await cli(["gap", "fix", "1", "F-2"], EM)).code).toBe(0);
  });

  test("a reported credential gap keeps a new request off the owner list", async () => {
    const { cli } = await reportedGap();
    await cli([
      "owner-need",
      "add",
      "C-1",
      "key for C-1",
      "--env",
      "GAP_TEST_KEY",
      "--kind",
      "credential",
      "--resource",
      "key",
    ]);
    expect((await cli(["owner-need", "list", "--all"])).out).toContain("C-1");
    expect((await cli(["owner-need", "list"])).out).not.toContain("C-1");
    await cli(["gap", "resource", "add", "human-action", "comment"]);
    await cli(["gap", "resource", "add", "decision", "pick"]);
    await cli(["owner-need", "add", "D-1", "pick one", "--kind", "decision", "--resource", "pick"]);
    await cli([
      "owner-need",
      "add",
      "E-1",
      "post a comment",
      "--kind",
      "human-action",
      "--resource",
      "comment",
    ]);
    const list = (await cli(["owner-need", "list"])).out;
    expect(list).toContain("D-1");
    expect(list).toContain("E-1");
    expect(list).not.toContain("C-1");
  });
});

describe("devd gap resource add", () => {
  test("refuses a name longer than the report can hold", async () => {
    const { cli } = setup();
    const long = "a".repeat(61);
    const r = await cli(["gap", "resource", "add", "credential", long]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("longer than 60 characters");
    const sized = await cli(["gap", "resource", "add", "credential", "a".repeat(60)]);
    expect(sized.code).toBe(0);
    const need = await cli([
      "owner-need",
      "add",
      "A-1",
      "x",
      "--env",
      "GAP_TEST_KEY",
      "--kind",
      "credential",
      "--resource",
      long,
    ]);
    expect(need.code).not.toBe(0);
  });
});

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 8, 10, 0);
const NO_CONFIG: Config = { connections: {}, projects: {} };

/** A home where each gap answer and fix card goes through the CLI and each step is the real one. */
async function cycleWorld() {
  const t = setup();
  t.clock.advance(NOW - t.clock.now());
  const withStore = <T>(fn: (s: Store) => T): T => {
    const o = Store.open(join(t.home, ".devd", "devd.db"), t.clock);
    if (!o.ok) throw new Error("store");
    try {
      return fn(o.value);
    } finally {
      o.value.close();
    }
  };
  const w = {
    ...t,
    withStore,
    step: (after = HOUR) => {
      t.clock.advance(after);
      return withStore((s) => gapStep(s, NO_CONFIG, t.clock.now()));
    },
    need: (card: string) =>
      t.cli([
        "owner-need",
        "add",
        card,
        `key for ${card}`,
        "--env",
        "GAP_TEST_KEY",
        "--kind",
        "credential",
        "--resource",
        "key",
      ]),
    meet: (card: string) =>
      withStore((s) => {
        const n = unmetOwnerNeeds(s).find((x) => x.card === card);
        if (n === undefined) throw new Error(`no need of ${card}`);
        meetOwnerNeed(s, n.id, "owner");
      }),
    done: (card: string, state = "Done") => {
      t.clock.advance(1);
      return withStore((s) =>
        s.upsertTrackerCard({
          connection: "c",
          linear_id: LinearId.parse(card),
          title: "t",
          state_id: "s",
          state_name: state,
          url: "",
          refreshed_at: t.clock.now(),
        }),
      );
    },
    state: () => withStore((s) => s.listGaps()[0]?.state),
    // A report of devd's own code to the owner is stored at em, so the two lists split by kind.
    owner: () =>
      withStore((s) =>
        s
          .messagesOf(["em"])
          .filter(
            (m) =>
              m.from_addr === "tick" &&
              (m.message_kind === "gap-reported" || m.message_kind === "gap-reopened"),
          ),
      ),
    em: () =>
      withStore((s) =>
        s
          .messagesOf(["em"])
          .filter(
            (m) =>
              m.from_addr === "tick" &&
              !(m.message_kind === "gap-reported" || m.message_kind === "gap-reopened"),
          ),
      ),
    changes: () => withStore((s) => s.gapChanges()),
  };
  await t.cli(["gap", "resource", "add", "credential", "key"]);
  await w.need("A-1");
  await w.need("B-1");
  w.step(0);
  return w;
}

/** A gap approved through the CLI whose fix card F-1 is Done and landed. */
async function landed() {
  const w = await cycleWorld();
  expect((await w.answer(["gap", "approve", "1"])).code).toBe(0);
  expect((await w.cli(["gap", "fix", "1", "F-1"], EM)).code).toBe(0);
  w.done("F-1");
  w.step();
  return w;
}

describe("the fix cycle through the CLI", () => {
  test("one EM message per approval; fix-landed, then fixed after a met request", async () => {
    const w = await cycleWorld();
    expect(w.owner()).toHaveLength(1);
    expect((await w.answer(["gap", "approve", "1"])).code).toBe(0);
    w.step();
    w.step();
    expect(w.em()).toHaveLength(1);
    expect((await w.cli(["gap", "fix", "1", "F-1"], EM)).code).toBe(0);
    w.step();
    expect(w.state()).toBe("approved");
    w.done("F-1");
    w.step();
    expect(w.state()).toBe("fix-landed");
    w.clock.advance(1000);
    w.meet("A-1");
    w.step();
    expect(w.state()).toBe("fixed");
  });

  test("a request met after the fix card is Done but before the next hourly run still verifies the fix", async () => {
    const w = await cycleWorld();
    await w.answer(["gap", "approve", "1"]);
    await w.cli(["gap", "fix", "1", "F-1"], EM);
    w.step();
    w.done("F-1");
    w.clock.advance(1000);
    w.meet("A-1");
    w.step();
    expect(w.state()).toBe("fixed");
  });

  test("a Canceled fix card does not land the fix", async () => {
    const w = await cycleWorld();
    await w.answer(["gap", "approve", "1"]);
    await w.cli(["gap", "fix", "1", "F-1"], EM);
    w.done("F-1", "Canceled");
    w.step();
    w.step(49 * HOUR);
    expect(w.state()).toBe("approved");
    expect(w.changes().some((c) => c.detail.result === "fix-landed")).toBe(false);
  });

  test("a request of a card the approval did not count does not verify the fix", async () => {
    const w = await landed();
    expect(w.state()).toBe("fix-landed");
    await w.need("C-1");
    w.step();
    w.clock.advance(1000);
    w.meet("C-1");
    w.step();
    expect(w.state()).toBe("fix-landed");
    w.meet("A-1");
    w.step();
    expect(w.state()).toBe("fixed");
  });

  test("a fixed gap keeps its state while older requests stay open, with no new report", async () => {
    const w = await cycleWorld();
    await w.need("C-1");
    w.step(0);
    w.clock.advance(HOUR);
    await w.answer(["gap", "approve", "1"]);
    await w.cli(["gap", "fix", "1", "F-1"], EM);
    w.done("F-1");
    w.step();
    w.clock.advance(1000);
    w.meet("A-1");
    w.step();
    expect(w.state()).toBe("fixed");
    const sent = w.owner().length;
    w.step();
    w.step();
    expect(w.state()).toBe("fixed");
    expect(w.owner()).toHaveLength(sent);
  });

  test("a fixed gap reopens when the cause is recorded after the fix on 2 new cards", async () => {
    const w = await landed();
    w.clock.advance(1000);
    w.meet("A-1");
    w.step();
    expect(w.state()).toBe("fixed");
    w.clock.advance(1000);
    await w.need("D-1");
    await w.need("E-1");
    w.step();
    expect(w.state()).toBe("reopened");
  });

  test("a reported gap that doubled while approved or fix-landed is reported again and keeps its state", async () => {
    const w = await cycleWorld();
    await w.answer(["gap", "approve", "1"]);
    await w.need("C-1");
    await w.need("D-1");
    w.step();
    expect(w.state()).toBe("approved");
    expect(w.owner()).toHaveLength(2);
    expect(w.owner()[1]?.text).toContain("blocks 4 cards");
    await w.cli(["gap", "fix", "1", "F-1"], EM);
    for (const c of ["E-1", "F-9", "G-1", "H-1"]) await w.need(c);
    w.clock.advance(1000);
    w.done("F-1");
    w.step();
    expect(w.state()).toBe("fix-landed");
    expect(w.owner()).toHaveLength(3);
    expect(w.owner()[2]?.text).toContain("blocks 8 cards");
  });

  test("reopened after 48 hours with no result; a second approval and fix card are stored", async () => {
    const w = await landed();
    w.step(48 * HOUR);
    expect(w.state()).toBe("reopened");
    expect(w.owner()).toHaveLength(2);
    expect(w.owner()[1]?.text).toContain("The fix did not work");
    await again(w);
  });

  test("reopened after the cause is stored on 2 new cards; a second approval and fix card are stored", async () => {
    const w = await landed();
    w.clock.advance(1000);
    await w.need("C-2");
    await w.need("D-2");
    w.step();
    expect(w.state()).toBe("reopened");
    expect(w.owner()).toHaveLength(2);
    await again(w);
  });
});

async function again(w: Awaited<ReturnType<typeof landed>>) {
  expect((await w.answer(["gap", "approve", "1"])).code).toBe(0);
  expect((await w.cli(["gap", "fix", "1", "F-2"], EM)).code).toBe(0);
  expect(w.em()).toHaveLength(2);
  const changes = w.changes();
  expect(changes.filter((c) => c.change === "answer")).toHaveLength(2);
  expect(changes.filter((c) => c.change === "fix-card").map((c) => c.detail.card)).toEqual([
    "F-1",
    "F-2",
  ]);
}

describe("an answer is stored whole or not at all", () => {
  test("when the message to the EM cannot be stored, the answer and the new state are not kept", async () => {
    const w = await cycleWorld();
    const raw = new Database(join(w.home, ".devd", "devd.db"));
    raw.run(
      "CREATE TRIGGER no_em_message BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'no message'); END",
    );
    raw.close();
    await w.answer(["gap", "approve", "1"]).catch(() => undefined);
    expect(w.state()).toBe("reported");
    expect(w.changes().filter((c) => c.change === "answer")).toHaveLength(0);
  });
});

describe("the project of a request comes from its card", () => {
  test("an owner call and an EM call without a project use the project of the card's connection", async () => {
    const { cli, home, clock } = setup();
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        connections: {
          c: {
            kind: "linear",
            workspace: "w",
            team: "A",
            api_key_env: "K",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { p: { repo: "/r", connection: "c" } },
      }),
    );
    const o = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!o.ok) throw new Error("store");
    o.value.addGapResource("p", "credential", "key");
    o.value.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      title: "t",
      state_id: "s",
      state_name: "Todo",
      url: "",
      refreshed_at: 1,
    });
    o.value.close();
    for (const env of [{}, EM]) {
      const r = await cli(
        [
          "owner-need",
          "add",
          "A-1",
          "a key",
          "--env",
          "GAP_TEST_KEY",
          "--env",
          "GAP_TEST_KEY",
          "--kind",
          "credential",
          "--resource",
          "key",
        ],
        env,
      );
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
    }
    expect(events(home, "owner_need.added").map((e) => e.data.project)).toEqual(["p", "p"]);
    const other = await cli(
      [
        "owner-need",
        "add",
        "Z-9",
        "a key",
        "--env",
        "GAP_TEST_KEY",
        "--env",
        "GAP_TEST_KEY",
        "--kind",
        "credential",
        "--resource",
        "key",
      ],
      {},
    );
    expect(other.code).not.toBe(0);
    expect(other.err).toContain("listed: none");
  });
});
