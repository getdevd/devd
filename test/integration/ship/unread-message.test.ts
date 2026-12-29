/** `devd ship` refuses to land while an actionable message to the card's session is unacked. */

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { shipCard } from "../../../src/ship/ship.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ShipRepo, storeReview, storeVerify, withStore } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// Worst case per shipCard test: setup and cleanup 6 s plus two ship calls with a real 3 s
// deadline each is 12 s. Six of them in a row are 72 s. The command test is cut at 45 s, above the 30 s ship deadline: setup
// and cleanup 6 s plus one call of at most 30 s, 36 s. Total 117 s, below the 120 s budget.
const SHIP_MS = 3_000;
setDefaultTimeout(12_000);

const STATES = [
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
  { id: "s-todo", name: "Todo" },
];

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

async function setup() {
  const repo = await ShipRepo.create(
    {},
    lastingTempDir("devd-two-stage-ship-", () => {}),
  );
  repo.config({ ship_mode: "direct" });
  await repo.commit({ "src/greet.ts": "export const greet = 1;\n" }, "Add the greeting");
  const clock = new SupervisedClock(10_000);
  const opened = Store.open(join(repo.home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Greet the user", "Say hello.");
  const open = openConnection(
    CONFIG,
    "p1",
    { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    fakeFactory({ one: tracker }).factory,
  );
  if (!open.ok) throw new Error(open.error.kind);
  const logger = new MemoryLogger(clock);
  const ship = () =>
    shipCard(
      { card: LinearId.parse("A-1"), cwd: repo.dir, repo: "example-handle2/one" },
      {
        store,
        clock,
        logger,
        git: gitRunner({ clock, logger, env: repo.env() }),
        host: () => new FakeCodeHost(repo.remote, clock),
        tracker: open.value,
        lockDir: join(repo.home, "locks"),
        deadlineMs: SHIP_MS,
      },
    );
  return { repo, store, ship };
}

async function ready() {
  const t = await setup();
  const key = await t.repo.key();
  storeVerify(t.store, "A-1", key, true);
  storeReview(t.store, "A-1", key, "PASS");
  return t;
}

async function refusedFor(t: Awaited<ReturnType<typeof ready>>, id: number) {
  const outcome = await t.ship();
  expect(outcome.kind).toBe("refused");
  const refusal = outcome.kind === "refused" ? outcome.refusal : null;
  expect(refusal?.code).toBe("unread-message");
  expect(refusal?.detail).toContain(`unread message ${id}`);
}

test("an unread owner message refuses ship and names its id", async () => {
  const t = await ready();
  const id = t.store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:A-1",
    text: "stop",
  });
  const before = await t.repo.remoteRef("refs/heads/main");
  await refusedFor(t, id);
  expect(await t.repo.remoteRef("refs/heads/main")).toBe(before);
});

test("an unread ask refuses ship and names its id", async () => {
  const t = await ready();
  const id = t.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:p1",
    to: "eng:A-1",
    text: "fix it",
  });
  await refusedFor(t, id);
});

test("an unread reply refuses ship and names its id", async () => {
  const t = await ready();
  const ask = t.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:A-1",
    to: "tl:p1",
    text: "which?",
  });
  const id = t.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p1",
    to: "eng:A-1",
    text: "this one",
    reply_to: ask,
  });
  await refusedFor(t, id);
});

test("two unread actionable messages are both named and nothing lands", async () => {
  const t = await ready();
  const a = t.store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:A-1",
    text: "stop",
  });
  const b = t.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:p1",
    to: "eng:A-1",
    text: "fix it",
  });
  const before = await t.repo.remoteRef("refs/heads/main");
  const outcome = await t.ship();
  expect(outcome.kind).toBe("refused");
  const refusal = outcome.kind === "refused" ? outcome.refusal : null;
  expect(refusal?.code).toBe("unread-message");
  expect(refusal?.detail).toContain(`unread message ${a}, ${b}`);
  expect(await t.repo.remoteRef("refs/heads/main")).toBe(before);
});

test("after the messages are acked ship lands", async () => {
  const t = await ready();
  const a = t.store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:A-1",
    text: "stop",
  });
  const b = t.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:p1",
    to: "eng:A-1",
    text: "fix it",
  });
  await refusedFor(t, a);
  const acked = t.store.ackMessages([a, b], ["eng:A-1"]);
  expect(acked.ok).toBe(true);
  expect((await t.ship()).kind).toBe("merged");
});

test("a status tell and a message to another card do not block ship", async () => {
  const t = await ready();
  t.store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tick",
    to: "eng:A-1",
    text: "status",
  });
  t.store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:A-2",
    text: "other card",
  });
  expect((await t.ship()).kind).toBe("merged");
});

test("the ship command refuses with the code and the id and the remote is unchanged", async () => {
  const repo = await ShipRepo.create(
    {},
    lastingTempDir("devd-unread-cli-", () => {}),
  );
  repo.config({ ship_mode: "direct" });
  await repo.commit({ "src/greet.ts": "export const greet = 1;\n" }, "Add the greeting");
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify(inClone(CONFIG, repo.dir)));
  const dbPath = join(repo.home, ".devd", "devd.db");
  const key = await repo.key();
  const id = withStore(dbPath, (store) => {
    storeVerify(store, "A-1", key, true);
    storeReview(store, "A-1", key, "PASS");
    return store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "eng:A-1",
      text: "stop",
    });
  });
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Greet the user", "Say hello.");
  const clock = new SupervisedClock(10_000);
  const host = new FakeCodeHost(repo.remote, clock);
  const reviewer = new FakeReviewer(() => ok({ message: "{}", usage: null }));
  let out = "";
  const deps: CliDeps = {
    clock,
    env: { ...repo.env(), DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    cwd: repo.dir,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: fakeFactory({ one: tracker }).factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("this test never starts a session");
    },
    git: (d) => gitRunner(d),
    codeHost: host.factory(),
    readStdin: async () => "",
  };
  const before = await repo.remoteRef("refs/heads/main");
  const code = await main(["ship", "A-1", "--project", "p1"], deps);
  expect(code).not.toBe(0);
  expect(out).toContain("refused unread-message");
  expect(out).toContain(`unread message ${id}`);
  expect(await repo.remoteRef("refs/heads/main")).toBe(before);
}, 45_000);
