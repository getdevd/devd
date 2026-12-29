/** The nine slow-loop measures: pure numbers from a fixture of plain rows. */
import { describe, expect, test } from "bun:test";
import {
  breaches,
  MIN_BASE,
  type SlowLoopInput,
  slowLoopMeasures,
  thresholdsOf,
} from "../../../src/metrics/slow-loop.ts";
import { c1Input } from "../../fixtures/slow-loop/c1.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const END = Date.UTC(2026, 11, 10, 9);
const at = (h: number) => END - h * HOUR;

const fixture = () => c1Input(END);

const byKey = (input: SlowLoopInput) =>
  Object.fromEntries(slowLoopMeasures(input, END).measures.map((m) => [m.key, m]));

describe("slowLoopMeasures", () => {
  test("computes the nine measures from the fixture", () => {
    const m = byKey(fixture());
    expect(Object.keys(m)).toHaveLength(9);
    expect(m.none_turns?.value).toBe(15);
    expect(m.engineer_context?.value).toBe(20);
    expect(m.owner_decisions?.value).toBe(19.05);
    expect(m.chains?.detail).toEqual({ cards: ["C-9"] });
    expect(m.relayed?.detail).toMatchObject({ hops: 21, relayed: 1 });
    expect(m.relayed?.detail).toMatchObject({ answered: 1 });
  });

  test("a base under 20 items is not judged", () => {
    const input = fixture();
    const m = byKey({ ...input, wakes: input.wakes.slice(0, MIN_BASE - 1) });
    expect(m.none_turns?.value).toBe("not judged");
    expect(m.none_turns?.base).toBe(MIN_BASE - 1);
    const few = byKey({ ...input, messages: input.messages.slice(0, 5) });
    expect(few.relayed?.value).toBe("not judged");
    expect(few.owner_decisions?.value).toBe("not judged");
  });

  test("a measure keeps at most 20 evidence ids", () => {
    const m = byKey(fixture());
    for (const x of Object.values(m)) expect(x.evidence.length).toBeLessThanOrEqual(20);
  });
});

describe("breaches", () => {
  test("uses the defaults, and a configured threshold replaces one", () => {
    const loop = slowLoopMeasures(fixture(), END);
    const keys = (set?: Record<string, number>) =>
      breaches(loop, thresholdsOf(set)).map((b) => b.measure.key);
    expect(keys()).toContain("engineer_context");
    expect(keys()).toContain("none_turns");
    expect(keys()).not.toContain("chains");
    expect(keys({ engineer_context: 50, none_turns: 50 })).not.toContain("engineer_context");
    expect(keys({ chains: 0 })).toContain("chains");
  });

  test("a lower threshold is breached below its limit, and not judged is never breached", () => {
    const loop = slowLoopMeasures(fixture(), END);
    expect(
      breaches(loop, thresholdsOf({ owner_decisions: 50 })).map((b) => b.measure.key),
    ).toContain("owner_decisions");
    const none = slowLoopMeasures({ ...fixture(), messages: [], turns: [], wakes: [] }, END);
    expect(breaches(none, thresholdsOf({ owner_decisions: 50 }))).toEqual([]);
    expect(DAY).toBeGreaterThan(0);
  });
});

describe("addresses and thresholds", () => {
  test("a message to a TL session id counts for its team lead, and a wake by id finds its mail", () => {
    const input = fixture();
    const toId = input.messages.map((m) => (m.to === "tl:p" ? { ...m, to: "s-tl" } : m));
    const m = byKey({ ...input, messages: toId });
    const plain = byKey(input);
    expect(m.tl_pending?.detail).toEqual(plain.tl_pending?.detail);
    expect(m.ask_share?.base).toBe(plain.ask_share?.base);
    const idWakes = byKey({
      ...input,
      messages: toId,
      wakes: input.wakes.map((w) => ({ ...w, session: "s-tl" })),
    });
    expect(idWakes.none_turns?.detail).toMatchObject({ none: 3 });
  });

  test("the evidence of a card-token breach follows the configured threshold", () => {
    const input = fixture();
    const loop = slowLoopMeasures(
      {
        ...input,
        turns: [
          ...input.turns,
          ...Array.from({ length: 22 }, (_, i) => ({
            session_id: "s-e1",
            at: at(30 + i * 24),
            input: 1000,
            cache_read: 0,
            cache_write: 0,
            output: 0,
          })),
        ],
      },
      END,
    );
    const evidenceAt = (limit: number) =>
      breaches(loop, thresholdsOf({ card_tokens: limit })).find(
        (b) => b.measure.key === "card_tokens",
      )?.evidence;
    expect(evidenceAt(0.5)).toEqual(["C-1"]);
    expect(evidenceAt(1_000_000)).toBeUndefined();
  });
});

describe("answers and relays by session id", () => {
  test("an ask sent to a TL session id is answered and relayed from tl:<project>", () => {
    const input = fixture();
    const toId = input.messages.map((m) =>
      m.type === "ask" && m.to === "tl:p" ? { ...m, to: "s-tl" } : m,
    );
    const m = byKey({ ...input, messages: toId });
    const plain = byKey(input);
    expect(m.relayed?.detail).toEqual(plain.relayed?.detail);
  });
});

describe("ask_share base", () => {
  const empty: Pick<SlowLoopInput, "sessions" | "turns" | "wakes"> = {
    sessions: [],
    turns: [],
    wakes: [],
  };
  const msg = (id: number, from: string, to: string, type: "message" | "ask" = "message") => ({
    id,
    at: at(2),
    from,
    to,
    type,
    reply_to: null,
    card: null,
    klass: null,
    acked_at: null,
  });
  const run = (messages: ReturnType<typeof msg>[]) => byKey({ ...empty, messages }).ask_share;
  const many = (n: number, from: string, to: string, first: number) =>
    Array.from({ length: n }, (_, i) => msg(first + i, from, to));
  const code = ["devd", "poll", "tick"];

  test("notices from code are outside the base", () => {
    const few = run([
      ...many(2, "tl:p", "eng:c", 1),
      ...code.map((f, i) => msg(10 + i, f, "tl:p")),
    ]);
    expect(few?.base).toBe(2);
    expect(few?.value).toBe("not judged");
    const notices = Array.from({ length: 30 }, (_, i) =>
      msg(100 + i, code[i % 3] ?? "devd", "tl:p"),
    );
    const lots = run([...many(20, "tl:p", "eng:c", 1), ...notices]);
    expect(lots?.base).toBe(20);
    expect(lots?.value).toBe(100);
    for (const id of lots?.evidence ?? []) expect(Number(id)).toBeLessThan(100);
  });

  test("messages from the operator session are outside the base", () => {
    const op = {
      session_id: "s-op",
      name: "operator",
      role: "operator",
      card_id: null,
      project: null,
    };
    const input = { ...empty, sessions: [op] };
    const go = (em: number, ops: number) =>
      byKey({
        ...input,
        messages: [...many(em, "em", "tl:p", 1), ...many(ops, "s-op", "tl:p", 100)],
      }).ask_share;
    expect(go(20, 30)?.base).toBe(20);
    expect(go(20, 30)?.value).toBe(100);
    expect(go(1, 2)?.base).toBe(1);
    expect(go(1, 2)?.value).toBe("not judged");
  });

  test("an upward report stays in the base and not in the numerator", () => {
    const m = run([...many(10, "eng:c", "tl:p", 1), ...many(10, "tl:p", "eng:c", 100)]);
    expect(m?.base).toBe(20);
    expect(m?.value).toBe(50);
    expect((m?.evidence ?? []).map(Number).every((id) => id < 100)).toBe(true);
  });
});
