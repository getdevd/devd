import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";

const CARD = "A-1";
const ADDR = "eng:A-1";
const V1 = { title: "T", description: "one" };
const V2 = { title: "T", description: "two" };

/** Loaded inside each test, so a base without the code fails by assertion. */
async function load() {
  const ship = await import("../../../src/ship/ship.ts");
  const rev = await import("../../../src/tick/card-rev.ts");
  expect(ship.staleRead).toBeDefined();
  return { staleRead: ship.staleRead, ...rev };
}

type Api = Awaited<ReturnType<typeof load>>;

function fresh(api: Api): Store {
  const opened = Store.open(":memory:", new FakeClock(1_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: "44444444-4444-4444-8444-444444444444",
    name: ADDR,
    role: "engineer",
    card_id: CARD,
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  api.recordEngineerRead(opened.value, CARD, V1);
  return opened.value;
}

const tell = (store: Store, from: string): number =>
  store.addMessage({ kind: "session-tell", type: "message", from, to: ADDR, text: "hi" });

const ack = (store: Store) => {
  const ids = store.pendingMessages([ADDR]).map((m) => m.id);
  if (ids.length > 0) store.ackMessages(ids, [ADDR]);
};

/** What a read does: `devd card show --body` and `devd ack`. */
const readAll = (api: Api, store: Store, text = V1) => {
  api.recordEngineerRead(store, CARD, text);
  ack(store);
};

test("a changed card text refuses and names the re-read command", async () => {
  const api = await load();
  const store = fresh(api);
  expect(api.staleRead(store, CARD, V1).ok).toBe(true);
  const res = api.staleRead(store, CARD, V2);
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.error.detail).toContain("devd card show A-1 --body");
});

test("an unread parent message refuses, with or without other senders", async () => {
  const api = await load();
  const store = fresh(api);
  tell(store, "eng:B-2");
  tell(store, "tl:other");
  expect(api.staleRead(store, CARD, V1).ok).toBe(true);
  tell(store, "tl:p1");
  const res = api.staleRead(store, CARD, V1);
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.error.detail).toContain("devd inbox");
  if (!res.ok) expect(res.error.detail).toContain("devd ack");
});

test("only a read of both the card and the ack clears the refusal", async () => {
  const api = await load();
  const store = fresh(api);
  tell(store, "tl:p1");
  api.recordEngineerRead(store, CARD, V2);
  expect(api.staleRead(store, CARD, V2).ok).toBe(false);
  const other = fresh(api);
  tell(other, "tl:p1");
  ack(other);
  expect(api.staleRead(other, CARD, V2).ok).toBe(false);
  readAll(api, store, V2);
  expect(api.staleRead(store, CARD, V2).ok).toBe(true);
});

test("a later edit or a later parent message refuses again", async () => {
  const api = await load();
  const store = fresh(api);
  tell(store, "tl:p1");
  readAll(api, store);
  expect(api.staleRead(store, CARD, V1).ok).toBe(true);
  expect(api.staleRead(store, CARD, V2).ok).toBe(false);
  tell(store, "em");
  expect(api.staleRead(store, CARD, V1).ok).toBe(false);
});

test("devd inbox --peek leaves a parent message unacknowledged and devd ack clears it", async () => {
  const api = await load();
  const { inboxCommand, ackCommand } = await import("../../../src/cli/messages.ts");
  const { depsFor } = await import("../../helpers/hq-world.ts");
  const { tempDir } = await import("../../helpers/tmp.ts");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), "{}");
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const ENG = "33333333-3333-4333-8333-333333333333";
  const TL = "11111111-1111-4111-8111-111111111111";
  const base: Omit<NewSession, "session_id" | "name" | "role"> = {
    card_id: null,
    project: "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  };
  store.insertSession({ ...base, session_id: TL, name: "tl:P", role: "tl" });
  store.insertSession({ ...base, session_id: ENG, name: ADDR, role: "engineer", card_id: CARD });
  api.recordEngineerRead(store, CARD, V1);
  // A parent writing from its session id is still a parent.
  const msg = store.addMessage({
    kind: "session-tell",
    type: "message",
    from: TL,
    to: ADDR,
    text: "change of plan",
  });
  expect(api.staleRead(store, CARD, V1).ok).toBe(false);
  const env = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: ENG, DEVD_ROLE: "engineer" };
  const code = await inboxCommand(
    ["--json", "--peek"],
    depsFor(
      { home, clock, env },
      () => {},
      () => {},
    ),
  );
  expect(code).toBe(0);
  expect(api.staleRead(store, CARD, V1).ok).toBe(false);
  const quiet = depsFor(
    { home, clock, env },
    () => {},
    () => {},
  );
  expect(await ackCommand([String(msg)], quiet)).toBe(0);
  expect(api.staleRead(store, CARD, V1).ok).toBe(true);
});

test("a message to a gone earlier session of the card does not block", async () => {
  const api = await load();
  const store = fresh(api);
  store.insertSession({
    session_id: "55555555-5555-4555-8555-555555555555",
    name: ADDR,
    role: "engineer",
    card_id: CARD,
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "gone",
    started_at: 0,
  });
  store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p1",
    to: "55555555-5555-4555-8555-555555555555",
    text: "old",
  });
  expect(api.staleRead(store, CARD, V1).ok).toBe(true);
});

test("a live Engineer with no kept read must read the card once", async () => {
  const api = await load();
  const store = fresh(api);
  const bare = Store.open(":memory:", new FakeClock(1_000_000));
  if (!bare.ok) throw new Error(bare.error.kind);
  expect(api.staleRead(bare.value, CARD, V1).ok).toBe(true);
  bare.value.insertSession({
    session_id: "66666666-6666-4666-8666-666666666666",
    name: ADDR,
    role: "engineer",
    card_id: CARD,
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  expect(api.staleRead(bare.value, CARD, V1).ok).toBe(false);
  api.recordEngineerRead(bare.value, CARD, V1);
  expect(api.staleRead(bare.value, CARD, V1).ok).toBe(true);
  expect(api.staleRead(store, CARD, V1).ok).toBe(true);
});

test("a brief that could not be delivered drops the kept read", async () => {
  const api = await load();
  const rev = await import("../../../src/tick/card-rev.ts");
  expect(rev.clearEngineerSnapshot).toBeDefined();
  const store = fresh(api);
  expect(api.staleRead(store, CARD, V1).ok).toBe(true);
  rev.clearEngineerSnapshot(store, CARD);
  expect(api.staleRead(store, CARD, V1).ok).toBe(false);
  api.recordEngineerRead(store, CARD, V1);
  expect(api.staleRead(store, CARD, V1).ok).toBe(true);
});
