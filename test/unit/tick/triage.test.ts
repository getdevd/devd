/**
 * The tick asks a cheap model about a pane only when the pane is idle and no code rule explains
 * it, and asks about all such panes in one call.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Config, describeConfigError, validateConfig } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import type { Finding } from "../../../src/tick/audit.ts";
import {
  ENG,
  ENG2,
  IDLE,
  START,
  say,
  sayAll,
  triageModules,
  triageWorld,
} from "../../helpers/triage-world.ts";

const ENG3 = "00000000-0000-4000-8000-0000000000e3";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const FRAME = "─".repeat(40);
const STATUS = "  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage";

type World = ReturnType<typeof triageWorld>;
const diagnostics = (w: World) => w.store.eventsOfKind("audit.triage-unsure");
const woken = (w: World) => w.sent.filter((s) => s.includes("triage"));
const assertOther = (w: World) => {
  expect(woken(w)).toEqual([]);
  expect(diagnostics(w).at(-1)?.data.reason).toBe("other");
};
const box = (text: string) => `${FRAME}\n${text}\n${FRAME}\n${STATUS}\n`;

/** The triage hash of a pane text that ends with a newline. */
const hashOf = (text: string) =>
  createHash("sha256")
    .update(text.split("\n").slice(0, -1).slice(-30).join("\n").slice(-4000))
    .digest("hex");

function engineer(triage = {}) {
  const w = triageWorld(triage);
  w.session(ENG, "engineer", "A-1");
  return w;
}

/** A pass that makes the call, with the pane idle for 2 minutes first. */
async function idlePass(w: World): Promise<void> {
  await w.settle();
  await w.pass();
}

describe("the idle gate", () => {
  test("a changed pane, one unchanged under 2 minutes and a busy one make no call", async () => {
    const changed = engineer();
    await changed.settle();
    changed.panes.set(ENG, "changed\n");
    await changed.pass();
    expect(changed.prompts).toHaveLength(0);

    const young = engineer();
    await young.pass();
    young.clock.advance(IDLE - 1);
    await young.pass();
    expect(young.prompts).toHaveLength(0);
    young.clock.advance(1);
    young.answers.push(say("working"));
    await young.pass();
    expect(young.prompts).toHaveLength(1);

    const busy = engineer();
    busy.panes.set(ENG, "working\nesc to interrupt\n");
    await idlePass(busy);
    expect(busy.prompts).toHaveLength(0);
  });

  test("the first look at a pane makes no call", async () => {
    const w = engineer();
    await w.pass();
    expect(w.prompts).toHaveLength(0);
    expect(w.store.triageRecord(ENG)).toBeNull();
  });
});

describe("the known state", () => {
  const cases: [string, (w: World, addr: string) => void][] = [
    [
      "an unanswered ask from it",
      (w, addr) => {
        w.store.addMessage({
          kind: "session-ask",
          type: "ask",
          from: addr,
          to: "tl:p",
          text: "which way?",
        });
        // A later message from someone other than the recipient: it does not answer the ask.
        w.store.addMessage({
          kind: "session-tell",
          type: "message",
          from: "em",
          to: addr,
          text: "later",
          acked: true,
        });
      },
    ],
    [
      "a pending message to it",
      (w, addr) =>
        w.store.addMessage({
          kind: "session-tell",
          type: "message",
          from: "tl:p",
          to: addr,
          text: "do x",
        }),
    ],
    [
      "a sent message newer than any received",
      (w, addr) => {
        w.store.addMessage({
          kind: "session-tell",
          type: "message",
          from: "tl:p",
          to: addr,
          text: "go",
          acked: true,
        });
        w.store.addMessage({
          kind: "session-tell",
          type: "message",
          from: addr,
          to: "tl:p",
          text: "done",
        });
      },
    ],
    [
      "a sent message and none received",
      (w, addr) =>
        w.store.addMessage({
          kind: "session-tell",
          type: "message",
          from: addr,
          to: "tl:p",
          text: "done",
        }),
    ],
  ];
  for (const [what, setup] of cases)
    for (const addr of [ENG, "eng:A-1"])
      test(`${what}, addressed to ${addr === ENG ? "the session id" : "the name"}, makes no call`, async () => {
        const w = engineer();
        setup(w, addr);
        await idlePass(w);
        expect(w.prompts).toHaveLength(0);
        expect(woken(w)).toEqual([]);
      });

  for (const session of [null, ENG2])
    test(`a block of its card after it started, naming ${session ?? "no session"}, makes no call`, async () => {
      const w = engineer();
      w.store.appendEvent("card.blocked", { card: "A-1", session, reason: "needs a key" });
      await idlePass(w);
      expect(w.prompts).toHaveLength(0);
      expect(woken(w)).toEqual([]);
    });

  test("a received message newer than its last sent one makes a call", async () => {
    const w = engineer();
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: ENG,
      to: "tl:p",
      text: "done",
    });
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: ENG,
      text: "next",
      acked: true,
    });
    w.answers.push(say("working"));
    await idlePass(w);
    expect(w.prompts).toHaveLength(1);
  });

  test("a block of its card from before it started makes a call", async () => {
    const w = triageWorld();
    w.store.appendEvent("card.blocked", { card: "A-1", session: null, reason: "old" });
    w.clock.advance(1000);
    w.session(ENG, "engineer", "A-1");
    w.answers.push(say("working"));
    await idlePass(w);
    expect(w.prompts).toHaveLength(1);
  });
});

describe("the known screens", () => {
  test("a lost API connection is stuck with no call", async () => {
    const w = engineer();
    w.panes.set(ENG, `work\nError: getaddrinfo EAI_AGAIN api.example\n${box("❯\u00a0")}`);
    await idlePass(w);
    expect(w.prompts).toHaveLength(0);
    expect(woken(w)).toHaveLength(1);
    expect(woken(w)[0]).toContain("triage says stuck: lost API connection or login");
  });

  test("text left in the input box is asking with no call", async () => {
    const w = engineer();
    w.panes.set(ENG, `work\n${box("❯\u00a0what did opus say")}`);
    await idlePass(w);
    expect(w.prompts).toHaveLength(0);
    expect(woken(w)[0]).toContain("triage says asking: text is waiting unsent at the prompt");
  });

  test("an empty input box, and typed text above later output, make a call", async () => {
    for (const pane of [
      `work\n${box("❯\u00a0")}`,
      `${box("❯ fix the test")}output\nmore output\n${box("❯\u00a0")}`,
    ]) {
      const w = engineer();
      w.panes.set(ENG, pane);
      w.answers.push(say("working"));
      await idlePass(w);
      expect(w.prompts).toHaveLength(1);
      expect(woken(w)).toEqual([]);
    }
  });

  test("a known screen wins over a stored working verdict for the same pane", async () => {
    const w = engineer();
    const pane = `work\nAPI Error: 500\n${box("❯\u00a0")}`;
    w.panes.set(ENG, pane);
    expect(w.store.startTriageBatch([{ session: ENG, hash: hashOf(pane) }], "2027-01-10", 10)).toBe(
      true,
    );
    w.store.saveTriageVerdict(ENG, hashOf(pane), "working", "");
    await idlePass(w);
    expect(w.store.triageRecord(ENG)?.state).toBe("working");
    expect(w.prompts).toHaveLength(0);
    expect(woken(w)[0]).toContain("triage says stuck");
  });

  test("a working answer gives no finding and no unsure event", async () => {
    const w = engineer();
    w.answers.push(say("working"));
    await idlePass(w);
    expect(w.prompts).toHaveLength(1);
    expect(w.sent).toEqual([]);
    expect(diagnostics(w)).toEqual([]);
  });
});

describe("one call for all panes", () => {
  function three() {
    const w = engineer();
    w.session(ENG2, "engineer", "A-2");
    w.session(ENG3, "engineer", "A-3");
    return w;
  }
  const item = (id: string, state = "asking") => ({ id, state, reason: `r-${id.slice(-2)}` });

  test("three idle panes make one call and each verdict reaches its own session", async () => {
    const w = three();
    w.answers.push(sayAll(item(ENG), item(ENG2, "stuck"), item(ENG3, "working")));
    await idlePass(w);
    expect(w.prompts).toHaveLength(1);
    for (const id of [ENG, ENG2, ENG3]) expect(w.prompts[0]).toContain(`BEGIN PANE ${id}`);
    expect(woken(w).sort()).toEqual([
      expect.stringContaining("(eng:A-1): triage says asking: r-e1"),
      expect.stringContaining("(eng:A-2): triage says stuck: r-e2"),
    ]);
  });

  const bad: [string, unknown[]][] = [
    ["left out", [item(ENG), item(ENG2)]],
    ["repeated", [item(ENG), item(ENG2), item(ENG3), item(ENG3, "stuck")]],
    ["with an invalid state", [item(ENG), item(ENG2), item(ENG3, "sleeping")]],
    ["with an unknown id beside it", [item(ENG), item(ENG2), item("other"), { id: ENG3 }]],
  ];
  for (const [what, items] of bad)
    test(`a pane ${what} is unsure and asked again; the others keep their verdicts`, async () => {
      const w = three();
      w.answers.push(sayAll(...items));
      await idlePass(w);
      expect(woken(w)).toHaveLength(2);
      expect(diagnostics(w).map((e) => e.data.session)).toEqual([ENG3]);
      expect(w.store.triageRecord(ENG3)?.state).toBeNull();
      w.answers.push(sayAll(item(ENG3, "working")));
      await w.pass();
      expect(w.prompts).toHaveLength(2);
      expect(w.prompts[1]).toContain(`BEGIN PANE ${ENG3}`);
      expect(w.prompts[1]).not.toContain(`BEGIN PANE ${ENG}`);
    });

  test("an unparseable answer makes every pane unsure", async () => {
    const w = three();
    w.answers.push("not json");
    await idlePass(w);
    expect(woken(w)).toEqual([]);
    expect(diagnostics(w)).toHaveLength(3);
  });

  test("ten idle panes make one call with the first 8", async () => {
    const w = triageWorld();
    const ids = Array.from(
      { length: 10 },
      (_, i) => `00000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`,
    );
    for (const [i, id] of ids.entries()) w.session(id, "engineer", `B-${i}`);
    w.answers.push(sayAll(...ids.slice(0, 8).map((id) => item(id, "working"))));
    await idlePass(w);
    expect(w.prompts).toHaveLength(1);
    for (const id of ids.slice(0, 8)) expect(w.prompts[0]).toContain(`BEGIN PANE ${id}`);
    for (const id of ids.slice(8)) expect(w.prompts[0]).not.toContain(id);
    expect(w.store.triageRecord(ids[9] ?? "")).toBeNull();
  });

  test("each call writes one log record", async () => {
    const w = three();
    w.answers.push(sayAll(item(ENG), item(ENG2, "working")));
    await idlePass(w);
    expect(w.logs).toEqual([
      {
        sessions: [ENG, ENG2, ENG3],
        states: ["asking", "working", "unsure-retry"],
        outcome: "ok",
        duration_ms: 0,
      },
    ]);
  });
});

describe("the claude provider path", () => {
  const USAGE = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
  };
  for (const [what, third] of [
    ["null", null],
    ["without a reason", { id: ENG3, state: "asking" }],
  ] satisfies [string, unknown][])
    test(`a third item ${what} keeps the two valid verdicts`, async () => {
      const w = engineer();
      w.session(ENG2, "engineer", "A-2");
      w.session(ENG3, "engineer", "A-3");
      const answer = {
        verdicts: [
          { id: ENG, state: "asking", reason: "one" },
          { id: ENG2, state: "stuck", reason: "two" },
          third,
        ],
      };
      const once: SessionRunner["once"] = async (req) =>
        ok({ value: req.schema.parse(answer), usage: USAGE });
      Object.assign(w.runner, { once });
      const { triageProviders } = await triageModules();
      const claude = triageProviders.claude;
      if (claude === undefined) throw new Error("no claude provider");
      await w.settle();
      await w.pass(claude);
      expect(woken(w)).toHaveLength(2);
      expect(diagnostics(w).map((e) => e.data.session)).toEqual([ENG3]);
    });
});

describe("stored verdicts and the cap", () => {
  test("a stored verdict is not asked again; a pane with an empty stored state is", async () => {
    const w = engineer();
    w.session(ENG2, "engineer", "A-2");
    w.session(ENG3, "engineer", "A-3");
    const day = new Date(START).toISOString().slice(0, 10);
    expect(
      w.store.startTriageBatch(
        [
          { session: ENG, hash: hashOf(`${ENG} line\n`) },
          { session: ENG2, hash: hashOf(`${ENG2} line\n`) },
        ],
        day,
        10,
      ),
    ).toBe(true);
    w.store.saveTriageVerdict(ENG, hashOf(`${ENG} line\n`), "working", "");
    w.answers.push(
      sayAll(
        { id: ENG2, state: "working", reason: "" },
        { id: ENG3, state: "working", reason: "" },
      ),
    );
    await idlePass(w);
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]).not.toContain(`BEGIN PANE ${ENG}`);
    expect(w.prompts[0]).toContain(`BEGIN PANE ${ENG2}`);
    expect(w.prompts[0]).toContain(`BEGIN PANE ${ENG3}`);
    expect(w.store.triageRecord(ENG)?.state).toBe("working");
  });

  test("startTriageBatch counts once, writes every entry, and changes nothing at the cap", () => {
    const w = engineer();
    const day = "2027-01-10";
    const a = [
      { session: ENG, hash: "h1" },
      { session: ENG2, hash: "h2" },
    ];
    expect(w.store.startTriageBatch(a, day, 2)).toBe(true);
    expect(w.store.triageRecord(ENG)).toEqual({ hash: "h1", state: null, reason: "" });
    expect(w.store.triageRecord(ENG2)?.hash).toBe("h2");
    expect(w.store.startTriageBatch([{ session: ENG, hash: "h3" }], day, 2)).toBe(true);
    expect(w.store.startTriageBatch([{ session: ENG, hash: "h4" }], day, 2)).toBe(false);
    expect(w.store.triageRecord(ENG)?.hash).toBe("h3");
  });

  test("at the cap no call starts and each pane is unsure with 'triage cap'", async () => {
    const w = engineer({ daily_cap: 1 });
    w.answers.push(say("working"));
    await idlePass(w);
    w.panes.set(ENG, "again\n");
    await idlePass(w);
    expect(w.prompts).toHaveLength(1);
    expect(diagnostics(w).at(-1)?.data.reason).toBe("triage cap");
  });

  test("a new UTC day resets the count, and a restart keeps it", async () => {
    const w = engineer({ daily_cap: 1 });
    w.answers.push(say("working"));
    await idlePass(w);
    w.restart();
    w.panes.set(ENG, "again\n");
    await idlePass(w);
    expect(w.prompts).toHaveLength(1);
    w.clock.advance(DAY);
    w.panes.set(ENG, "next day\n");
    w.answers.push(say("working"));
    await idlePass(w);
    expect(w.prompts).toHaveLength(2);
  });

  test("a cap of 0 replays no stored verdict and reports no known screen", async () => {
    for (const pane of ["plain\n", `work\nEAI_AGAIN\n${box("❯\u00a0")}`]) {
      const w = engineer({ daily_cap: 0 });
      w.panes.set(ENG, pane);
      w.store.startTriageBatch([{ session: ENG, hash: hashOf(pane) }], "2027-01-10", 10);
      w.store.saveTriageVerdict(ENG, hashOf(pane), "asking", "needs a yes");
      await idlePass(w);
      expect(w.prompts).toHaveLength(0);
      expect(w.sent).toEqual([]);
      expect(diagnostics(w)).toHaveLength(0);
    }
  });

  test("a cap of 0 turns triage off: no call, no wake", async () => {
    const w = engineer({ daily_cap: 0 });
    await idlePass(w);
    expect(w.prompts).toHaveLength(0);
    expect(w.sent).toEqual([]);
    expect(diagnostics(w)).toHaveLength(0);
  });
});

describe("failed calls", () => {
  test("a call over 30 s makes every pane unsure, counts, and is asked again next pass", async () => {
    const w = engineer({ daily_cap: 2 });
    w.session(ENG2, "engineer", "A-2");
    w.answers.push(() => new Promise<string>(() => {}));
    await w.settle();
    const first = w.pass();
    await new Promise<void>((resolve) => setImmediate(resolve));
    w.clock.advance(30_000);
    await first;
    expect(w.prompts).toHaveLength(1);
    expect(diagnostics(w).map((e) => e.data.session)).toEqual([ENG, ENG2]);
    expect(w.logs.at(-1)).toMatchObject({
      outcome: "timeout",
      states: ["unsure-retry", "unsure-retry"],
    });
    w.answers.push(
      sayAll({ id: ENG, state: "working", reason: "" }, { id: ENG2, state: "working", reason: "" }),
    );
    await w.pass();
    expect(w.prompts).toHaveLength(2);
    w.panes.set(ENG, "another pane\n");
    await idlePass(w);
    expect(w.prompts).toHaveLength(2);
    expect(diagnostics(w).at(-1)?.data.reason).toBe("triage cap");
  });

  for (const [kind, answer] of [
    ["a provider error", new Error("private error")],
    ["invalid JSON", "not json"],
    ["an invalid item", say("invalid")],
  ] satisfies [string, string | Error][]) {
    test(`${kind} is unsure, kept private, and retried after a restart`, async () => {
      const w = engineer();
      w.panes.set(ENG, "private pane\n");
      w.answers.push(answer, say("asking", "needs a decision"));
      await idlePass(w);
      assertOther(w);
      expect(JSON.stringify(diagnostics(w))).not.toContain("private");
      w.restart();
      await w.pass();
      expect(w.prompts).toHaveLength(2);
      expect(woken(w)[0]).toContain("needs a decision");
    });
  }
});

describe("what stays", () => {
  test("the last 30 lines, cut to 4000 characters", async () => {
    const w = engineer();
    w.panes.set(ENG, `${Array.from({ length: 50 }, (_, i) => `row ${i}`).join("\n")}\n`);
    w.answers.push(say("working"));
    await idlePass(w);
    expect(w.prompts[0]).toContain("row 49");
    expect(w.prompts[0]).toContain("row 20");
    expect(w.prompts[0]).not.toContain("row 19");
    const { triageText } = await import("../../../src/tick/triage.ts");
    expect(triageText(["x".repeat(5000)])).toHaveLength(4000);
  });

  test("a stored verdict is replayed with no call between 2 and 10 minutes; at 10 the audit opens no stall blocker", async () => {
    const w = engineer();
    w.answers.push(say("asking", "needs a yes"));
    await idlePass(w);
    w.clock.advance(5 * MINUTE);
    w.fail.send = true;
    await w.pass();
    w.fail.send = false;
    expect(w.prompts).toHaveLength(1);
    expect(woken(w)).toHaveLength(1);
    w.clock.advance(3 * MINUTE);
    await w.pass();
    // A still pane is no finding: no blocker and no message.
    expect(w.store.listBlockers().some((b) => b.cause === "audit-stall")).toBe(false);
    expect(w.prompts).toHaveLength(1);
  });

  test("a reason that quotes pane frame characters reaches the owner without them", async () => {
    const w = engineer();
    w.answers.push(say("asking", "it shows ──── and ❯ yes"));
    await idlePass(w);
    expect(woken(w)[0]).toContain("triage says asking: it shows  and  yes");
  });

  test("an unsure verdict is diagnostic only, with its fields", async () => {
    const w = engineer();
    w.answers.push(say("unsure", "unknown"));
    await idlePass(w);
    expect(woken(w)).toEqual([]);
    expect(diagnostics(w)[0]?.data).toEqual({
      session: ENG,
      role: "engineer",
      verdict: "unsure",
      reason: "other",
      pane_hash: expect.any(String),
    });
  });

  test("the TL of the project gets the wake of its Engineer", async () => {
    const w = engineer();
    w.session("00000000-0000-4000-8000-0000000000a1", "tl");
    w.answers.push(say("stuck", "loop"));
    await idlePass(w);
    expect(w.sent.map((s) => s.split("|")[0])).toEqual(["tl:p"]);
  });

  for (const [what, pane, answer] of [
    ["a stored verdict", "plain\n", say("asking", "needs a yes")],
    ["a known screen", `work\n${box("❯\u00a0hello")}`, undefined],
  ] satisfies [string, string, string | undefined][])
    test(`through deliver, ${what} is retried after a failed send and not resent at any age`, async () => {
      const { deliver } = await import("../../../src/tick/audit.ts");
      const w = engineer();
      w.panes.set(ENG, pane);
      if (answer !== undefined) w.answers.push(answer);
      w.fail.send = true;
      await idlePass(w);
      expect(w.sent).toEqual([]);
      w.fail.send = false;
      await w.pass();
      expect(woken(w)).toHaveLength(1);
      const found: Finding = {
        key: `triage:${ENG}`,
        kind: "triage",
        session: ENG,
        card: "A-1",
        owner: "em",
        detail: woken(w)[0]?.split(": ").slice(-2).join(": ") ?? "",
        state: "asking",
      };
      // The config names the test provider, so the context is built while it is registered.
      const { triageProviders } = await triageModules();
      triageProviders.fake = async () => "";
      const ctx = w.ctx();
      delete triageProviders.fake;
      // The state is the same: no age sends it again.
      w.clock.advance(48 * 60 * MINUTE);
      expect(await deliver(ctx, found)).toBe(false);
      expect(woken(w)).toHaveLength(1);
    });
});

describe("the resend state", () => {
  const record = (w: World) => w.store.auditSent(`triage:${ENG}`);
  /** Shows `pane` and runs a pass that sees it idle; the model gives `answer` if it is asked. */
  async function idleOn(w: World, pane: string, answer?: string): Promise<void> {
    w.panes.set(ENG, pane);
    if (answer !== undefined) w.answers.push(answer);
    await idlePass(w);
  }

  test("a reworded reason on a new pane sends nothing new", async () => {
    const w = engineer();
    await idleOn(w, "p1\n", say("asking", "r-one"));
    await idleOn(w, "p2\n", say("asking", "r-two"));
    expect(w.prompts).toHaveLength(2);
    expect(woken(w)).toHaveLength(1);
    expect(woken(w)[0]).toContain("r-one");
    expect(record(w)?.sentHash).toBe("asking");
  });

  test("a busy pass keeps the record, so the same ask is not sent again", async () => {
    const w = engineer();
    await idleOn(w, "p1\n", say("asking", "r-one"));
    w.panes.set(ENG, "p1\nesc to interrupt\n");
    await w.pass();
    expect(record(w)).not.toBeNull();
    await idleOn(w, "p3\n", say("asking", "r-one"));
    expect(w.prompts).toHaveLength(2);
    expect(woken(w)).toHaveLength(1);
  });

  test("a known-state pass keeps the record, so the same ask is not sent again", async () => {
    const w = engineer();
    await idleOn(w, "p1\n", say("asking", "r-one"));
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: ENG,
      text: "do x",
    });
    w.clock.advance(MINUTE);
    await w.pass();
    expect(w.prompts).toHaveLength(1);
    expect(record(w)).not.toBeNull();
    const ids = w.store.pendingMessages([ENG]).map((m) => m.id);
    expect(w.store.ackMessages(ids, [ENG]).ok).toBe(true);
    await idleOn(w, "p2\n", say("asking", "r-one"));
    expect(w.prompts).toHaveLength(2);
    expect(woken(w)).toHaveLength(1);
  });

  test("a new state word is sent", async () => {
    const w = engineer();
    await idleOn(w, "p1\n", say("asking", "r-one"));
    await idleOn(w, "p2\n", say("stuck", "r-one"));
    expect(woken(w)).toHaveLength(2);
    expect(woken(w)[1]).toContain("triage says stuck");
  });

  test("a working verdict between two asks forgets the record, so the second ask is sent", async () => {
    const w = engineer();
    await idleOn(w, "p1\n", say("asking", "r-one"));
    await idleOn(w, "p2\n", say("working"));
    expect(record(w)).toBeNull();
    await idleOn(w, "p3\n", say("asking", "r-one"));
    expect(woken(w)).toHaveLength(2);
  });

  test("a stored working verdict replayed with no call also forgets the record", async () => {
    const w = engineer();
    await idleOn(w, "p1\n", say("asking", "r-one"));
    const h2 = hashOf("p2\n");
    expect(w.store.startTriageBatch([{ session: ENG, hash: h2 }], "2027-01-10", 10)).toBe(true);
    w.store.saveTriageVerdict(ENG, h2, "working", "");
    expect(w.store.triageRecord(ENG)).toMatchObject({ hash: h2, state: "working" });
    await idleOn(w, "p2\n");
    expect(w.prompts).toHaveLength(1);
    expect(record(w)).toBeNull();
    await idleOn(w, "p3\n", say("asking", "r-one"));
    expect(woken(w)).toHaveLength(2);
  });

  test("the record of an ended session is forgotten", async () => {
    const w = engineer();
    await idleOn(w, "p1\n", say("asking", "r-one"));
    expect(record(w)).not.toBeNull();
    expect(w.store.recordSessionExit(ENG, null)).toBe(true);
    await w.pass();
    expect(record(w)).toBeNull();
  });

  test("a failed message write saves no record, and the next pass sends", async () => {
    const w = engineer();
    await w.settle();
    w.answers.push(say("asking", "r-one"));
    w.fail.send = true;
    await w.pass();
    expect(record(w)).toBeNull();
    expect(w.sent).toEqual([]);
    w.fail.send = false;
    await w.pass();
    expect(woken(w)).toHaveLength(1);
    expect(record(w)?.sentHash).toBe("asking");
  });
});

describe("providers", () => {
  test("a provider is called with the prompt alone", async () => {
    const w = engineer();
    const argc: number[] = [];
    await w.settle();
    await w.pass(async (...args) => {
      argc.push(args.length);
      return say("working");
    });
    expect(argc).toEqual([1]);
  });

  test("tick resolves the provider through the registry on each pass", async () => {
    const w = engineer();
    const first: string[] = [];
    const second: string[] = [];
    await w.settle();
    await w.pass(async (prompt) => {
      first.push(prompt);
      return say("stuck", "from the first");
    });
    w.panes.set(ENG, "another pane\n");
    await w.settle();
    await w.pass(async (prompt) => {
      second.push(prompt);
      return say("asking", "from the second");
    });
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(w.sent[0]).toContain("from the first");
    expect(w.sent[1]).toContain("from the second");
  });

  test("the registry holds claude, and a second entry makes its name valid in the config", async () => {
    const { triageProviders } = await triageModules();
    expect(Object.keys(triageProviders)).toEqual(["claude"]);
    const raw = { tick: { triage: { provider: "second" } } };
    expect(validateConfig("c.json", raw).ok).toBe(false);
    triageProviders.second = async () => say("working");
    try {
      expect(validateConfig("c.json", raw).ok).toBe(true);
    } finally {
      delete triageProviders.second;
    }
  });

  test("config load reads the registry itself: claude is valid with the registry empty", async () => {
    const { triageProviders } = await triageModules();
    const kept = { ...triageProviders };
    for (const k of Object.keys(triageProviders)) delete triageProviders[k];
    try {
      expect(validateConfig("c.json", { tick: { triage: { provider: "claude" } } }).ok).toBe(true);
      expect(validateConfig("c.json", { tick: { triage: { provider: "nope" } } }).ok).toBe(false);
    } finally {
      Object.assign(triageProviders, kept);
    }
  });
});

describe("the config", () => {
  const problem = (triage: unknown): string => {
    const res = validateConfig("c.json", { tick: { triage } });
    return res.ok ? "" : describeConfigError(res.error);
  };

  test("defaults: claude, haiku, 200", async () => {
    await triageModules();
    const { tickTriage } = await import("../../../src/core/config.ts");
    expect(tickTriage(Config.parse({}))).toEqual({
      provider: "claude",
      model: "haiku",
      dailyCap: 200,
    });
  });

  test("an unknown provider fails and names the key", async () => {
    await triageModules();
    expect(problem({ provider: "nope" })).toContain("tick.triage.provider");
  });

  const caps: [string, unknown][] = [
    ["negative", -1],
    ["fractional", 1.5],
    ["text", "ten"],
  ];
  for (const [what, cap] of caps) {
    test(`a ${what} daily_cap fails and names the key`, () => {
      expect(problem({ daily_cap: cap })).toContain("tick.triage.daily_cap");
    });
  }

  test("a cap of 0 is valid", () => {
    expect(problem({ daily_cap: 0 })).toBe("");
  });
});

describe("the claude provider", () => {
  const asked: { model?: string; prompt: string }[] = [];
  const USAGE = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
  };
  const runner: Pick<SessionRunner, "once"> = {
    async once(req) {
      asked.push(req);
      if (req.prompt === "fail") return err({ kind: "once-failed", detail: "boom" });
      return ok({
        value: req.schema.parse({ verdicts: [{ id: "x", state: "stuck", reason: "r" }] }),
        usage: USAGE,
      });
    },
  };

  test("asks the bound runner once with the bound model and returns the answer as JSON text", async () => {
    const { triageProviders } = await triageModules();
    const { bindClaude } = await import("../../../src/tick/triage-providers/claude.ts");
    bindClaude("haiku", runner);
    const text = await triageProviders.claude?.("look");
    expect(JSON.parse(text ?? "")).toEqual({
      verdicts: [{ id: "x", state: "stuck", reason: "r" }],
    });
    expect(asked).toEqual([expect.objectContaining({ prompt: "look", model: "haiku" })]);
  });

  test("a failed call throws", async () => {
    const { triageProviders } = await triageModules();
    const { bindClaude } = await import("../../../src/tick/triage-providers/claude.ts");
    bindClaude("haiku", runner);
    await expect(triageProviders.claude?.("fail")).rejects.toThrow("boom");
  });
});

describe("unsure routing and audit isolation", () => {
  test("unsure Engineer and TL are silent; actionable verdicts keep their recipients", async () => {
    const w = triageWorld();
    const tl = "00000000-0000-4000-8000-0000000000a1";
    w.session(tl, "tl");
    w.session(ENG, "engineer", "A-1");
    w.answers.push(
      sayAll({ id: tl, state: "unsure", reason: "" }, { id: ENG, state: "unsure", reason: "" }),
    );
    await idlePass(w);
    expect(w.sent).toEqual([]);
    expect(
      diagnostics(w)
        .map((e) => e.data.role)
        .sort(),
    ).toEqual(["engineer", "tl"]);
    w.panes.set(tl, "changed tl");
    w.panes.set(ENG, "changed engineer");
    await w.settle();
    await w.pass(async () =>
      sayAll(
        { id: tl, state: "asking", reason: "needs decision" },
        { id: ENG, state: "asking", reason: "needs decision" },
      ),
    );
    expect(w.sent.some((m) => m.startsWith("tl:p|") && m.includes("eng:A-1"))).toBe(true);
    expect(w.sent.some((m) => m.startsWith("em|") && m.includes("tl:p"))).toBe(true);
  });

  test("an unreadable pane makes no diagnostic while another unsure pane does", async () => {
    const w = engineer();
    w.session(ENG2, "engineer", "A-2");
    w.panes.delete(ENG);
    w.answers.push(say("unsure", "", ENG2));
    await idlePass(w);
    expect(diagnostics(w).map((e) => e.data.session)).toEqual([ENG2]);
  });
});
