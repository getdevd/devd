/**
 * Inside a pass, a commit of another handle to another table keeps the remembered need blockers,
 * sessions and ended cards; a commit to the same table, an update of a row too, is seen.
 * Command: bun test test/integration/tick/pass-table-reads-other-table.test.ts
 */

import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { Store, storeQueryCounts } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const whole = (m: string): number => storeQueryCounts().get(`${m}:whole`) ?? 0;

test("a commit to another table keeps the rows; a commit to the same table is seen", () => {
  const dir = tempDir("devd-other-table-");
  const path = join(dir, "devd.db");
  const open = (): Store => {
    const opened = Store.open(path, new FakeClock(NOW));
    if (!opened.ok) throw new Error(JSON.stringify(opened.error));
    return opened.value;
  };
  const store = open();
  const other = open();
  let n = 0;
  const sessionId = (): string => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  const addSession = (s: Store, id = sessionId()): string => {
    s.insertSession({
      session_id: id,
      name: `eng:R-${n}`,
      role: "engineer",
      card_id: `R-${n}`,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: `h-${n}`,
      cwd: dir,
      status: "running",
      started_at: NOW + n,
    });
    return id;
  };
  const addNeed = (s: Store): void => {
    addOwnerNeed(s, {
      card: `R-${++n}`,
      what: "a key",
      env: null,
      machine: "hq",
      project: "p",
      by: "eng",
    });
  };
  const methods: ("needBlockerStates" | "listSessions" | "endedCards")[] = [
    "needBlockerStates",
    "listSessions",
    "endedCards",
  ];
  const readAll = (): void => {
    for (const m of methods) store[m]();
  };
  const sinceWhole = (f: () => void): Record<string, number> => {
    const before = Object.fromEntries(methods.map((m) => [m, whole(m)]));
    f();
    return Object.fromEntries(methods.map((m) => [m, whole(m) - (before[m] ?? 0)]));
  };
  try {
    const id = addSession(other);
    store.beginPassReads();
    readAll();

    // A session commit: only the session list reads again.
    expect(
      sinceWhole(() => {
        addSession(other);
        readAll();
      }),
    ).toEqual({ needBlockerStates: 0, listSessions: 1, endedCards: 0 });
    expect(store.listSessions().length).toBe(2);

    // A need commit: only the need blockers read again.
    expect(
      sinceWhole(() => {
        addNeed(other);
        readAll();
      }),
    ).toEqual({ needBlockerStates: 1, listSessions: 0, endedCards: 0 });
    expect(store.needBlockerStates().length).toBe(1);

    // A card.done event: only the ended cards read again.
    expect(
      sinceWhole(() => {
        other.appendEvent("card.done", { card: "R-99" });
        readAll();
      }),
    ).toEqual({ needBlockerStates: 0, listSessions: 0, endedCards: 1 });
    expect(store.endedCards().length).toBe(1);

    // An update of one session row by another handle is seen by the next call.
    const substate = (): string | undefined =>
      store.listSessions().find((s) => s.session_id === id)?.substate;
    const first = substate();
    other.setSessionLive(id, "waiting-in-hook");
    expect(first).not.toBe("waiting");
    expect(substate()).toBe("waiting");
  } finally {
    store.endPassReads();
    store.close();
    other.close();
  }
});
