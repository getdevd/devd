/** The route of a blocker: owner needs and asks are blocker kinds; code gives each its first holder. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import * as needs from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;

function open() {
  const res = Store.open(join(tempDir(), "d.db"), new FakeClock(START));
  if (!res.ok) throw new Error("store");
  return res.value;
}

const need = (store: Store, card: string, kind: string) =>
  needs.addOwnerNeed(store, {
    card,
    what: `a ${kind}`,
    env: null,
    machine: "hq",
    project: "p",
    by: "eng",
    kind,
  });

/** The route module, or null on a tree that has none: a test then fails by its assertion. */
const loadRoute = () => import("../../../src/core/blocker-route.ts").catch(() => null);

const KINDS = ["credential", "spend", "decision", "human-action", "deploy", "test-environment"];

describe("the route of a need and an ask", () => {
  test("each kind of need and an owner-decision ask gets its holder, a deadline and a recheck", () => {
    const store = open();
    expect(typeof needs.ownerListAsks).toBe("function");
    const ids = KINDS.map((k, i) => need(store, `A-${i + 1}`, k));
    const ask = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-9",
      to: "owner",
      text: "which one?",
      ask_kind: "owner-decision",
    });
    const holders = ids.map((id) => {
      const b = store.listBlockers().find((x) => x.cause === `owner-need.${id}`);
      expect(b).toMatchObject({ kind: "need", state: "open", substate: "open" });
      expect(b?.deadline_at).not.toBeNull();
      expect(JSON.parse(b?.recheck ?? "{}")).toMatchObject({ kind: "holder-answer" });
      return b?.owner;
    });
    expect(holders).toEqual(["owner", "owner", "owner", "owner", "tl:p", "tl:p"]);
    const askBlocker = store.listBlockers().find((x) => x.cause === `ask.${ask}`);
    expect(askBlocker).toMatchObject({ kind: "ask", owner: "owner", state: "open" });
    expect(askBlocker?.deadline_at).toBe(START + 24 * 60 * MIN);
    expect(JSON.parse(askBlocker?.recheck ?? "{}")).toMatchObject({ kind: "holder-answer" });
    expect(needs.ownerListAsks(store).map((b) => b.cause)).toEqual([`ask.${ask}`]);
    store.close();
  });

  test("the owner list holds the four owner needs and nothing else", () => {
    const store = open();
    expect(typeof needs.ownerListNeeds).toBe("function");
    for (const [i, k] of KINDS.entries()) need(store, `A-${i + 1}`, k);
    expect(needs.ownerListNeeds(store).map((n) => n.kind)).toEqual([
      "credential",
      "spend",
      "decision",
      "human-action",
    ]);
    store.close();
  });

  test("a need that its check meets closes its blocker", () => {
    const store = open();
    expect(typeof needs.ownerListNeeds).toBe("function");
    const id = need(store, "A-1", "credential");
    expect(needs.meetOwnerNeed(store, id, "devd")).toBe(true);
    expect(
      store.listBlockers({ all: true }).find((b) => b.cause === `owner-need.${id}`),
    ).toMatchObject({
      state: "closed",
      substate: "closed",
    });
    expect(needs.ownerListNeeds(store)).toEqual([]);
    store.close();
  });

  test("a closed ask closes its blocker", () => {
    const store = open();
    const ask = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-9",
      to: "owner",
      text: "which one?",
      ask_kind: "owner-decision",
    });
    store.closeOwnerMessage(ask);
    expect(store.listBlockers({ all: true }).find((b) => b.cause === `ask.${ask}`)?.state).toBe(
      "closed",
    );
    store.close();
  });

  test("a need or ask for a TL with no known project goes to the EM; an unknown ask kind throws", async () => {
    const route = await loadRoute();
    expect(route).not.toBeNull();
    const blockerRoute = route?.blockerRoute;
    if (blockerRoute === undefined) return;
    expect(blockerRoute({ type: "need", needKind: "deploy", project: null })).toBe("em");
    expect(() => blockerRoute({ type: "ask", askKind: "nope", project: "p" })).toThrow();
    expect(blockerRoute({ type: "card", project: "p" })).toBe("tl:p");
  });

  test("a need of a card that ends closes its blocker, and the source holds no promote", () => {
    const store = open();
    const id = need(store, "A-1", "decision");
    store.endCard("A-1", "done");
    expect(store.listBlockers().find((b) => b.cause === `owner-need.${id}`)).toBeUndefined();
    store.close();
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const p = join(dir, f);
        return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
      });
    const text = walk(join(import.meta.dir, "../../../src"))
      .map((f) => readFileSync(f, "utf8"))
      .join("\n");
    expect(text).not.toContain("promoteOwnerNeed");
    expect(text).not.toContain("owner_need.promoted");
    expect(text).not.toMatch(/\bpromoted:\s*boolean/);
  });
});
