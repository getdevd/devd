import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Clock } from "../../../src/core/clock.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { askEscalateMinutes, type Config, loadConfig } from "../../../src/core/config.ts";
import type { MessageRow } from "../../../src/core/store.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * This file keeps a copy of `escalateAsks` and `chainOf` as they read the store before the
 * "asks only" change (a plain `messagesOf` of the levels, filtered to asks), so a test can
 * prove the new code (which reads only ask rows) gives the same store writes on the same
 * fixture. The copy is for this test only: production code never calls it.
 */

const MINUTE_MS = 60_000;

function legacyHopOf(
  to: string,
): { readonly next: string; readonly key: "tl" | "em" | "lead" } | null {
  if (to.startsWith("tl:")) return { next: "em", key: "tl" };
  if (to === "em") return { next: "lead", key: "em" };
  if (to === "lead") return { next: "owner", key: "lead" };
  return null;
}

type LegacyChain = {
  readonly answers: Map<number, MessageRow>;
  readonly parentOf: Map<number, number>;
  readonly escalatedTo: Set<string>;
};

function legacyChainOf(store: Store, messages: readonly MessageRow[]): LegacyChain {
  const answers = new Map<number, MessageRow>();
  const byId = new Map(messages.map((m) => [m.id, m]));
  for (const m of messages) {
    if (m.reply_to === null || m.type !== "message" || answers.has(m.reply_to)) continue;
    const ask = byId.get(m.reply_to);
    if (ask?.type === "ask" && m.to_addr === ask.from_addr) answers.set(m.reply_to, m);
  }
  const parentOf = new Map<number, number>();
  const escalatedTo = new Set<string>();
  for (const e of store.eventsOfKind("ask.escalated")) {
    escalatedTo.add(`${e.data.message}:${e.data.level}`);
    if (typeof e.data.message === "number" && typeof e.data.ask === "number")
      parentOf.set(e.data.ask, e.data.message);
  }
  return { answers, parentOf, escalatedTo };
}

function legacyCopyAnswers(store: Store, chain: LegacyChain): void {
  const { answers, parentOf } = chain;
  for (const [child, parent] of [...parentOf].sort((a, b) => b[0] - a[0])) {
    const answer = answers.get(child);
    if (answer === undefined || answers.has(parent)) continue;
    try {
      const original = store.getMessage(parent);
      if (original === null) continue;
      const id = store.addMessage({
        kind: "session-answer",
        type: "message",
        from: original.to_addr,
        to: original.from_addr,
        text: answer.text,
        reply_to: parent,
      });
      answers.set(parent, store.getMessage(id) ?? answer);
    } catch {
      // The next poll tries again.
    }
  }
}

function legacyAncestorAnswered(chain: LegacyChain, id: number): boolean {
  for (let up = chain.parentOf.get(id); up !== undefined; up = chain.parentOf.get(up))
    if (chain.answers.has(up)) return true;
  return false;
}

/** Card lookups are never exercised: every fixture ask comes from a plain address with no
 * card id in its text, so both implementations treat `card` as null throughout. */
function legacyCardOfAsk(): string | null {
  return null;
}

function legacyRootOf(store: Store, chain: LegacyChain, ask: MessageRow): MessageRow {
  let root = ask;
  for (let up = chain.parentOf.get(root.id); up !== undefined; up = chain.parentOf.get(root.id)) {
    const parent = store.getMessage(up);
    if (parent === null) break;
    root = parent;
  }
  return root;
}

function legacySettledBy(chain: LegacyChain, ask: MessageRow): boolean {
  return chain.answers.has(ask.id);
}

function legacySettle(store: Store, settled: Set<number>, ask: MessageRow): void {
  try {
    store.settleAsk(ask.id);
    settled.add(ask.id);
  } catch {
    // The next poll tries again.
  }
}

function legacyStoreEscalation(store: Store, ask: MessageRow, next: string, text: string): void {
  try {
    store.atomically(() => {
      const id = store.addMessage({
        kind: "ask-escalated",
        type: "ask",
        from: ask.to_addr,
        to: next,
        text: `escalated from ask ${ask.id}, unanswered: ${text}`,
        escalated_from: ask.id,
        ...(next === "owner" ? { class: "BLOCKED", owner_must_clear: true } : {}),
      });
      store.appendEvent("ask.escalated", { message: ask.id, level: next, ask: id });
    });
  } catch {
    // Nothing was stored; the next poll tries again.
  }
}

function legacyDueForHop(
  config: Config,
  chain: LegacyChain,
  ask: MessageRow,
  now: number,
): boolean {
  const hop = ask.to_addr === "owner" ? null : legacyHopOf(ask.to_addr);
  if (hop === null || chain.escalatedTo.has(`${ask.id}:${hop.next}`)) return false;
  if (now - ask.created_at < askEscalateMinutes(config, hop.key) * MINUTE_MS) return false;
  return !legacyAncestorAnswered(chain, ask.id);
}

function legacyEscalateOne(store: Store, chain: LegacyChain, ask: MessageRow): void {
  const hop = legacyHopOf(ask.to_addr);
  if (hop === null) return;
  legacyStoreEscalation(store, ask, hop.next, legacyRootOf(store, chain, ask).text);
}

function legacyEscalateAsks(store: Store, clock: Clock, config: Config): void {
  try {
    store.closeAsks();
    const levels = [...Object.keys(config.projects ?? {}).map((p) => `tl:${p}`), "em", "lead"];
    const messages = store.messagesOf([...levels, ...levels.map((a) => `auto:${a}`)]);
    const asks = messages.filter((m) => m.type === "ask").map((m) => m.id);
    const replies = store.answersToMany(asks);
    const chain = legacyChainOf(store, [...messages, ...replies]);
    legacyCopyAnswers(store, chain);
    store.closeAsks();
    const settled = store.closedAsksAmong(asks);
    for (const ask of messages) {
      if (ask.type !== "ask" || settled.has(ask.id)) continue;
      const card = legacyCardOfAsk();
      if (card === null && legacySettledBy(chain, ask)) legacySettle(store, settled, ask);
      else if (legacyDueForHop(config, chain, ask, clock.now()))
        legacyEscalateOne(store, chain, ask);
    }
  } catch {
    // The store could not be read; the next poll tries again.
  }
}

async function legacyPollOnce(store: Store, clock: Clock, config: Config): Promise<void> {
  legacyEscalateAsks(store, clock, config);
  try {
    store.remindUnansweredEm(config.blocked?.after_min ?? 10);
  } catch {
    // The transaction rolls back on a write failure; later polls retry without blocking other work.
  }
}

const T0 = 1_800_000_000_000;

/** Every address the fixture touches, enough to pull every message either escalation wrote. */
const ADDRS = [
  "tl:devd",
  "em",
  "lead",
  "owner",
  "auto:tl:devd",
  "auto:em",
  "auto:lead",
  "engineer-1",
  "engineer-2",
  "engineer-3",
  "engineer-4",
  "engineer-5",
  "engineer-6",
  "engineer-7",
  "engineer-8",
  "eng:MOX-9",
  "stranger",
  "stranger2",
  "stranger3",
  "random-session",
];

/**
 * Builds the fixture the card's acceptance criterion names: asks to and from each level and
 * `auto:` address, a reply from a level and one from another address to the same ask (in
 * both id orders), two replies to one ask, an ask escalated once whose child has an answer
 * and whose parent has none, a settled ask, and an ask past its hop deadline next to a fresh
 * one that is not. Deterministic, so running it twice on two stores gives identical ids.
 */
function seed(store: Store, clock: FakeClock): void {
  const ask = (from: string, to: string, text: string): number =>
    store.addMessage({ kind: "session-ask", type: "ask", from, to, text });
  // A session-to-session answer, exactly as `answerMessage` lets any address reply to an ask.
  const reply = (askId: number, from: string, text: string): void => {
    const res = store.answerMessage(askId, from, text);
    if (!res.ok) throw new Error(res.error.kind);
  };
  // An ask already escalated once, so its answer's text, once copied to the parent, is
  // where a chosen-reply precedence actually shows up in what the store ends up holding.
  const escalate = (parentId: number, from: string, to: string): number => {
    const id = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from,
      to,
      text: `escalated from ask ${parentId}, unanswered: chain`,
      escalated_from: parentId,
    });
    store.appendEvent("ask.escalated", { message: parentId, level: to, ask: id });
    return id;
  };

  // A reply from another address, then a later reply from the level: the level's answer is
  // the one `copyAnswers` carries up to the parent.
  const parent1 = ask("engineer-2", "tl:devd", "chain ask 1");
  const child1 = escalate(parent1, "tl:devd", "em");
  reply(child1, "stranger", "stranger reply");
  reply(child1, "em", "em reply");

  // Two replies from the same level: the lower id is the one carried up.
  const parent2 = ask("engineer-3", "tl:devd", "chain ask 2");
  const child2 = escalate(parent2, "tl:devd", "em");
  reply(child2, "em", "first em reply");
  reply(child2, "em", "second em reply");

  // A reply from an `auto:` level address beats one from another address with a lower id.
  const parent3 = ask("engineer-4", "tl:devd", "chain ask 3");
  const child3 = escalate(parent3, "tl:devd", "em");
  reply(child3, "stranger2", "stranger2 reply");
  reply(child3, "auto:em", "auto em reply");

  // An ask sent by an `auto:` level address.
  ask("auto:tl:devd", "em", "from auto ask");

  // An answer from neither a level nor its `auto:` form still settles the ask.
  const direct = ask("engineer-5", "tl:devd", "direct ask");
  reply(direct, "random-session", "direct reply");

  // Due for its next hop: no reply, no escalation yet.
  ask("engineer-6", "tl:devd", "due ask");

  // Settled before the pass runs: stays closed, never escalates.
  const settled = ask("engineer-7", "tl:devd", "settled ask");
  store.settleAsk(settled);

  // Escalated once already; the child has an answer, the parent does not yet.
  const chainParent = ask("engineer-8", "tl:devd", "chain ask");
  const chainChild = escalate(chainParent, "tl:devd", "em");
  reply(chainChild, "em", "chain answer");

  // An ask from an engineer straight to em: an earlier reply from another address, then a
  // later one from em. The em reply is the one the chain keeps, regardless of id order.
  const engToEm = ask("eng:MOX-9", "em", "engineer asks em directly");
  reply(engToEm, "stranger3", "stranger3 reply");
  reply(engToEm, "em", "em final reply");

  // Asks to and from `lead` and every level's `auto:` form, so each level and its `auto:`
  // address appears as both a sender and a recipient somewhere in the fixture.
  ask("em", "lead", "em asks lead"); // to lead, due to escalate to owner
  ask("lead", "owner", "lead direct ask"); // from lead, terminal (to_addr is owner)
  ask("auto:lead", "owner", "auto lead direct ask"); // from auto:lead, terminal
  ask("auto:em", "lead", "auto em asks lead"); // from auto:em, due to escalate to owner
  ask("em", "auto:tl:devd", "to auto tl:devd"); // to auto:tl:devd, terminal
  ask("tl:devd", "auto:em", "to auto em"); // to auto:em, terminal
  ask("em", "auto:lead", "to auto lead"); // to auto:lead, terminal

  // Past the 30-minute hop deadline for `tl`, `em` and `lead`.
  clock.advance(31 * MINUTE_MS);

  // Fresh: created right before the pass, so it is not due yet.
  ask("engineer-1", "tl:devd", "fresh ask");
}

function openStore(path: string, clock: FakeClock): Store {
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

function configFor(): Config {
  const home = homeWith({
    machines: { hq: { slots: 4 } },
    projects: { devd: { repo: tempDir() } },
  });
  const loaded = loadConfig(join(home, ".devd", "config.json"));
  if (!loaded.ok) throw new Error("config");
  return loaded.value;
}

/** Strips ids and timestamps that are not under test, keeping every field escalation cares about. */
function dump(store: Store): unknown {
  return {
    messages: store.messagesOf(ADDRS),
    escalated: store.eventsOfKind("ask.escalated").map((e) => e.data),
    settled: store.eventsOfKind("ask.settled").map((e) => e.data),
  };
}

describe("ask escalation equivalence", () => {
  test("one escalateAsks pass gives the same store writes as today's code", async () => {
    const config = configFor();

    const clockA = new FakeClock(T0);
    const storeA = openStore(join(tempDir(), "a.db"), clockA);
    seed(storeA, clockA);
    await pollOnce({
      store: storeA,
      clock: clockA,
      config,
      env: {},
      tracker: () => {
        throw new Error("no tracker");
      },
    });

    const clockB = new FakeClock(T0);
    const storeB = openStore(join(tempDir(), "b.db"), clockB);
    seed(storeB, clockB);
    await legacyPollOnce(storeB, clockB, config);

    expect(dump(storeA)).toEqual(dump(storeB));
  });
});
