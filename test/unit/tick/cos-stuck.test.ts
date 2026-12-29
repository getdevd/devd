/**
 * Where the chief of staff is the only standing session, a stuck chief of staff opens one owner
 * need that `devd owner` lists and counts. Nothing is faked but the pane read: the store, the
 * audit step, the wake cap and the CLI are real.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import { wakeAllowed } from "../../../src/sessions/wake.ts";
import * as audit from "../../../src/tick/audit.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

type AuditCtx = audit.AuditCtx;
type Finding = audit.Finding;

/** The fixed subject of the need. */
const COS_SUBJECT = "chief-of-staff";
/** Read through the namespace: where the step is absent a pass does nothing and a test fails by its assertion. */
const keepCosStuck: typeof audit.keepCosStuck = audit.keepCosStuck ?? (() => {});
const START = 1_800_000_000_000;
const ALONE: AuditCtx["config"] = {};
const NOT_ALONE: AuditCtx["config"] = { machines: { hq: { slots: 1 } } };

function world(alone = true) {
  const clock = new FakeClock(START);
  const home = homeWith({});
  const opened = Store.openAt(join(home, ".devd", "devd.db"), undefined, clock, {
    standIn: alone ? ["ops"] : [],
  });
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const add = (id: string, name: string, role: SessionRow["role"], card: string | null) => {
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: card,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: START,
    });
    const row = store.getSession(id);
    if (row === null) throw new Error("session");
    return row;
  };
  const em = add("00000000-0000-4000-8000-0000000000e1", "em", "em", null);
  const eng = add("00000000-0000-4000-8000-0000000000e2", "eng:A-1", "engineer", "A-1");
  store.addMessage({ kind: "session-tell", type: "message", from: "owner", to: "em", text: "hi" });
  const finding = (row: SessionRow, state: string, reason = "waits for a yes"): Finding => ({
    key: `triage:${row.session_id}`,
    kind: "triage",
    session: row.session_id,
    card: row.card_id,
    owner: "em",
    detail: `triage says ${state}: ${reason}`,
    state,
  });
  const keep = (
    config: AuditCtx["config"],
    sessions: SessionRow[],
    out: Finding[],
    working: string[] = [],
  ) => keepCosStuck({ store, config }, sessions, out, new Set(working));
  const needs = () => unmetOwnerNeeds(store).filter((n) => n.card === COS_SUBJECT);
  return { home, store, clock, em, eng, finding, keep, needs };
}

describe("a stuck chief of staff, alone", () => {
  for (const state of ["asking", "stuck"]) {
    test(`a verdict ${state} opens one need with the reason and the waiting count`, () => {
      const w = world();
      w.keep(ALONE, [w.em], [w.finding(w.em, state)]);
      w.keep(ALONE, [w.em], [w.finding(w.em, state)]);
      const [need, ...rest] = w.needs();
      expect(rest).toEqual([]);
      expect(need?.kind).toBe("human-action");
      expect(need?.holder).toBe("owner");
      expect(need?.what).toContain("waits for a yes");
      expect(need?.what).toContain("1 message wait");
      expect(need?.what).toContain("devd pane em");
    });
  }

  test("a working verdict closes a need that a verdict opened", () => {
    const w = world();
    w.keep(ALONE, [w.em], [w.finding(w.em, "asking")]);
    w.keep(ALONE, [w.em], [], [w.em.session_id]);
    expect(w.needs()).toEqual([]);
  });

  test("the end of the session closes the need", () => {
    const w = world();
    w.keep(ALONE, [w.em], [w.finding(w.em, "stuck")]);
    w.keep(ALONE, [], []);
    expect(w.needs()).toEqual([]);
  });

  test("a stuck Engineer opens none", () => {
    const w = world();
    w.keep(ALONE, [w.em, w.eng], [w.finding(w.eng, "stuck")]);
    expect(w.needs()).toEqual([]);
  });

  test("another verdict of em opens none", () => {
    const w = world();
    w.keep(ALONE, [w.em], [w.finding(w.em, "idle")]);
    expect(w.needs()).toEqual([]);
  });
});

test("when the chief of staff is not alone no need opens", () => {
  const w = world(false);
  w.keep(NOT_ALONE, [w.em], [w.finding(w.em, "asking")]);
  expect(w.needs()).toEqual([]);
});

describe("the wake cap", () => {
  /** Three wakes with the message unread, then the call that meets the cap. */
  function capped(w: ReturnType<typeof world>): void {
    for (let i = 0; i < 3; i++) {
      w.store.recordWake(w.em.session_id, []);
      w.clock.advance(60_000);
    }
    expect(wakeAllowed(w.em, w.store, w.clock)).toBe(false);
  }

  test("alone, it opens the need once and a second call adds none", () => {
    const w = world();
    capped(w);
    expect(wakeAllowed(w.em, w.store, w.clock)).toBe(false);
    expect(w.needs().length).toBe(1);
  });

  test("a triage need and the cap make one need", () => {
    const w = world();
    w.keep(ALONE, [w.em], [w.finding(w.em, "asking")]);
    capped(w);
    expect(w.needs().length).toBe(1);
  });

  test("an ack closes it and a working verdict does not", () => {
    const w = world();
    capped(w);
    w.keep(ALONE, [w.em], [], [w.em.session_id]);
    expect(w.needs().length).toBe(1);
    const [m] = w.store.pendingMessages(["em"]);
    w.clock.advance(1_000);
    if (m === undefined) throw new Error("no message");
    w.store.ackMessages([m.id], ["em"]);
    w.keep(ALONE, [w.em], []);
    expect(w.needs()).toEqual([]);
  });

  test("not alone, it opens none", () => {
    const w = world(false);
    capped(w);
    expect(w.needs()).toEqual([]);
  });
});

describe("devd owner", () => {
  async function ownerOut(w: ReturnType<typeof world>, ...args: string[]) {
    const res = await run(["owner", ...args], { home: w.home, clock: w.clock });
    expect(res.code).toBe(0);
    return res.out;
  }

  test("lists the need once in both views, counts it once, and drops it when it closes", async () => {
    const w = world();
    w.keep(ALONE, [w.em], [w.finding(w.em, "asking")]);
    w.keep(ALONE, [w.em], [w.finding(w.em, "asking")]);
    const id = w.needs()[0]?.id;
    for (const flag of [[], ["--all"]]) {
      const text = await ownerOut(w, ...flag);
      expect(text.split(`need ${id}`).length).toBe(2);
      expect(text).toContain("waits for a yes");
    }
    expect((await ownerOut(w, "--count")).trim()).toBe("1");
    w.keep(ALONE, [w.em], [], [w.em.session_id]);
    expect(await ownerOut(w)).toBe("no open requests\n");
    expect((await ownerOut(w, "--count")).trim()).toBe("0");
  });
});
