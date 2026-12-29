import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { seedVerifier } from "../../helpers/verifier-seed.ts";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const SESSION = "00000000-0000-4000-8000-0000000000c1";

function world(): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  seedVerifier(store, "A-1", OLD, "00000000-0000-4000-8000-0000000000c0");
  store.appendEvent("card.landed", {
    card: "A-1",
    connection: "c",
    seq: 2,
    commit: NEW,
    repos: [],
  });
  store.insertSession({
    session_id: SESSION,
    name: "ver:A-1:c1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "v",
    cwd: "/w",
    status: "running",
    started_at: 3,
    verifier: true,
  });
  return store;
}

type Record = (
  store: Store,
  card: string,
  session: string,
  landing?: { commit: string; seq: number },
) => void;

async function recorder(): Promise<Record> {
  const mod: { recordVerifyStarted?: Record } | null = await import(
    "../../../src/flow/rounds.ts"
  ).catch(() => null);
  const fn = mod?.recordVerifyStarted;
  expect(fn).toBeDefined();
  if (fn === undefined) throw new Error("recordVerifyStarted is missing");
  return fn;
}

describe("recordVerifyStarted", () => {
  test("a hand spawn records one start for the newest landing", async () => {
    const store = world();
    const recordVerifyStarted = await recorder();
    recordVerifyStarted(store, "A-1", SESSION);
    recordVerifyStarted(store, "A-1", SESSION);
    const starts = store
      .cardEventsOfKind("A-1", "verify.started")
      .filter((e) => e.data.session === SESSION);
    expect(starts).toHaveLength(1);
    expect(starts[0]?.data.commit).toBe(NEW);
    expect(starts[0]?.data.seq).toBe(2);
    expect(store.verifierRefusal(SESSION, "A-1", NEW)).toBeNull();
  });

  test("a start the tick wrote is not written twice", async () => {
    const store = world();
    const recordVerifyStarted = await recorder();
    recordVerifyStarted(store, "A-1", SESSION, { commit: NEW, seq: 2 });
    recordVerifyStarted(store, "A-1", SESSION);
    expect(
      store.cardEventsOfKind("A-1", "verify.started").filter((e) => e.data.session === SESSION),
    ).toHaveLength(1);
  });

  test("a newer landing recorded by the spawn is kept: one start per session", async () => {
    const store = world();
    const recordVerifyStarted = await recorder();
    recordVerifyStarted(store, "A-1", SESSION);
    recordVerifyStarted(store, "A-1", SESSION, { commit: OLD, seq: 1 });
    const starts = store
      .cardEventsOfKind("A-1", "verify.started")
      .filter((e) => e.data.session === SESSION);
    expect(starts).toHaveLength(1);
    expect(starts[0]?.data).toMatchObject({ commit: NEW, seq: 2 });
  });
});
