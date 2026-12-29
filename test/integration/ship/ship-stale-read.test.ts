import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type ShipDeps, shipCard } from "../../../src/ship/ship.ts";
import { recordEngineerRead } from "../../../src/tick/card-rev.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { realClock } from "../../helpers/race.ts";
import { ShipRepo, storeReview, storeVerify } from "../../helpers/ship-repo.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// Five ship calls, each with a 4 s deadline: a chain of 20 s, and the file's setup is two git
// children. The refusals return at once; only the last call lands the card.
const CALL_MS = 4_000;
setDefaultTimeout(28_000);

const CONFIG: Config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
};

test("ship refuses once for a changed card or an unread parent message, then goes on", async () => {
  const sid = "00000000-0000-4000-8000-000000000001";
  const r = await ShipRepo.create(
    {},
    lastingTempDir("devd-ship-stale-", () => {}),
  );
  r.config({ ship_mode: "direct" });
  await r.commit({ "src/greet.ts": "export const greet = 1;\n" }, "Add the greeting");
  const clock = realClock;
  const opened = Store.open(join(r.home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new FakeTracker([
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done" },
    { id: "s-todo", name: "Todo" },
  ]);
  tracker.put("A-1", "In Progress", "Greet the user", "Say hello.");
  const open = openConnection(
    CONFIG,
    "p1",
    { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    fakeFactory({ one: tracker }).factory,
  );
  if (!open.ok) throw new Error(open.error.kind);
  store.insertSession({
    session_id: sid,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: sid,
    cwd: r.dir,
    status: "running",
    started_at: 1_000,
  });
  const key = await r.key(r.dir);
  storeVerify(store, "A-1", key, true);
  storeReview(store, "A-1", key, "PASS");
  const logger = new MemoryLogger(clock);
  const call = (extra: Partial<ShipDeps> = {}) =>
    shipCard(
      { card: LinearId.parse("A-1"), cwd: r.dir, repo: "example-handle2/one" },
      {
        store,
        clock,
        logger,
        git: gitRunner({ clock, logger, env: r.env() }),
        host: () => new FakeCodeHost(r.remote, clock),
        tracker: open.value,
        lockDir: join(r.home, "locks"),
        deadlineMs: CALL_MS,
        startDeadline: (ms: number) => clockDeadline(clock, ms),
        ...extra,
      },
    );
  const reason = (o: Awaited<ReturnType<typeof call>>) => (o.kind === "refused" ? o.reason : "");
  const read = (description: string) =>
    recordEngineerRead(store, "A-1", { title: "Greet the user", description });

  // 1. The card changed after the Engineer read it.
  read("Say hi.");
  const changed = await call();
  expect(changed.kind).toBe("refused");
  expect(reason(changed)).toContain("devd card show A-1 --body");
  // 2. It read the card again; now a parent message waits.
  read("Say hello.");
  store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p1",
    to: "eng:A-1",
    text: "plan changed",
  });
  const parent = await call();
  expect(parent.kind).toBe("refused");
  expect(reason(parent)).toContain("devd ack");
  // 3. On a worker, HQ answers instead of the local store.
  store.ackMessages(
    store.pendingMessages(["eng:A-1"]).map((m) => m.id),
    ["eng:A-1"],
  );
  const held = await call({ parentUnacked: async () => ok(true) });
  expect(held.kind).toBe("refused");
  const down = await call({ parentUnacked: async () => err("no route") });
  expect(down.kind).toBe("refused");
  expect(reason(down)).toContain("HQ cannot be reached");
  // 4. Card read, nothing unacked: the call goes on as before.
  const landed = await call({ parentUnacked: async () => ok(false) });
  expect(landed.kind).toBe("merged");
});
