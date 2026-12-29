/**
 * A write of a tick pass is seen by the later steps of the pass, and a session that another
 * store handle changed after the pass read is not stopped or resumed again.
 * Command: bun test test/integration/tick/pass-store-writes.test.ts
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewBlocker, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;

function open(path: string): Store {
  const opened = Store.open(path, new FakeClock(NOW));
  if (!opened.ok) throw new Error(JSON.stringify(opened.error));
  return opened.value;
}

function engineer(store: Store, id: string, card: string) {
  store.insertSession({
    session_id: id,
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: `devd-session-${id}`,
    cwd: tempDir("devd-pass-writes-cwd-"),
    status: "running",
    started_at: NOW,
  });
}

const blocker = (card: string): NewBlocker => ({
  card,
  project: "p",
  cause: "c",
  detail: "d",
  remedy_kind: "config",
  remedy: "r",
  recheck: JSON.stringify({ kind: "holder-answer" }),
  stage: "todo",
  fixture: false,
  kind: "card",
  holder: "tl:p",
});

test("a blocker, a session stop and a card event of one step are seen by the next step", () => {
  const store = open(":memory:");
  engineer(store, "s1", "R-1");
  store.appendEvent("card.created", { card: "R-1" });
  store.beginPassReads();
  // The first reads of the pass.
  expect(store.listBlockers()).toHaveLength(0);
  expect(store.getSession("s1")?.status).toBe("running");
  expect(store.cardEventsOfKind("R-1", "card.created")).toHaveLength(1);
  // A step writes all three.
  const opened = store.openBlocker(blocker("R-1")).blocker;
  expect(store.recordSessionExit("s1", "done")).toBe(true);
  store.appendEvent("card.created", { card: "R-1" });
  // The next step sees each write.
  expect(store.listBlockers().map((b) => b.id)).toEqual([opened.id]);
  expect(store.getSession("s1")?.status).toBe("gone");
  expect(store.cardEventsOfKind("R-1", "card.created")).toHaveLength(2);
  // A blocker closed in the pass is closed for the next read too.
  store.closeBlocker(opened.id, "fixed", "tl-fix");
  expect(store.listBlockers()).toHaveLength(0);
  expect(store.listBlockers({ all: true })[0]?.state).toBe("closed");
  store.endPassReads();
  store.close();
});

test("a session another handle stopped after the pass read is not stopped or resumed again", () => {
  const path = join(tempDir("devd-pass-writes-"), "devd.db");
  const mine = open(path);
  const other = open(path);
  engineer(mine, "s1", "R-1");
  engineer(mine, "s2", "R-2");
  mine.beginPassReads();
  expect(mine.getSession("s1")?.status).toBe("running");
  expect(mine.getSession("s2")?.status).toBe("running");
  expect(other.recordSessionExit("s1", "done")).toBe(true);
  // The pass read still shows s1 running, but the stop reads the row itself.
  expect(mine.getSession("s1")?.status).toBe("running");
  expect(mine.recordSessionExit("s1", "done")).toBe(false);
  // The other handle resumed s1 after the pass read s2 as gone: no second resume.
  expect(mine.recordSessionExit("s2", "done")).toBe(true);
  expect(mine.getSession("s2")?.status).toBe("gone");
  expect(other.markSessionResumed("s2")).toBe(true);
  expect(mine.markSessionResumed("s2")).toBe(false);
  expect(other.eventsOfKind("session.resume").filter((e) => e.data.session === "s2")).toHaveLength(
    1,
  );
  mine.endPassReads();
  mine.close();
  other.close();
});
