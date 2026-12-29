import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inboxCommand } from "../../../src/cli/messages.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TL = "11111111-1111-4111-8111-111111111111";
const ENV_HELD = {
  tl: {
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_SESSION_ID: "11111111-1111-4111-8111-111111111111",
    DEVD_ROLE: "tl",
    DEVD_PROJECT: "P",
  },
};
const EM = "22222222-2222-4222-8222-222222222222";

const ENV = {
  tl: {
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_SESSION_ID: TL,
    DEVD_ROLE: "tl",
    DEVD_PROJECT: "P",
  },
  em: { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM, DEVD_ROLE: "em" },
};

/** A world with a 1 minute wait limit, shorter than the default batch time. */
function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ inbox: { wait_minutes: 1 }, hook: { batch_minutes: { tl: 10, em: 10 } } }),
  );
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const row = (over: Partial<NewSession>): NewSession => ({
    session_id: TL,
    name: "tl:P",
    role: "tl",
    card_id: null,
    project: "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
    ...over,
  });
  store.insertSession(row({}));
  store.insertSession(row({ session_id: EM, name: "em", role: "em", project: null }));
  const send = (from: string, to: string) =>
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from,
      to,
      text: "hi",
      urgency: "low",
    });
  const wait = async (env: Record<string, string>) => {
    let out = "";
    const code = await inboxCommand(
      ["--wait"],
      depsFor(
        { home, clock, env },
        (t) => {
          out += t;
        },
        () => {},
      ),
    );
    store.close();
    return { code, out };
  };
  return { store, send, wait, clock };
}

describe("inbox --wait at its limit", () => {
  test("one held message is reported", async () => {
    const w = world();
    w.send("eng:A-1", "tl:P");
    const t0 = w.clock.now();
    expect((await w.wait(ENV.tl)).out.split("\n").filter(Boolean)).toHaveLength(1);
    expect(w.clock.now() - t0).toBeGreaterThanOrEqual(60_000);
  });

  test("no pending message prints no messages", async () => {
    const w = world();
    expect(await w.wait(ENV.tl)).toEqual({ code: 0, out: "no messages\n" });
  });

  test("two held messages are counted", async () => {
    const w = world();
    w.send("eng:A-1", "tl:P");
    w.send("eng:A-2", "tl:P");
    const t0 = w.clock.now();
    expect((await w.wait(ENV.tl)).out.split("\n").filter(Boolean)).toHaveLength(2);
    expect(w.clock.now() - t0).toBeGreaterThanOrEqual(60_000);
  });

  test("an acked message is not counted", async () => {
    const w = world();
    const id = w.send("eng:A-1", "tl:P");
    expect(w.store.ackMessages([id], [TL, "tl:P"]).ok).toBe(true);
    expect((await w.wait(ENV.tl)).out).toBe("no messages\n");
  });

  test("an owner message ends the wait before the limit", async () => {
    const w = world();
    w.send("owner", "tl:P");
    const t0 = w.clock.now();
    expect((await w.wait(ENV.tl)).out.split("\n").filter(Boolean)).toHaveLength(1);
    expect(w.clock.now() - t0).toBeLessThan(60_000);
  });

  test("an EM sees a held message", async () => {
    const w = world();
    w.send("tl:P", "em");
    const t0 = w.clock.now();
    expect((await w.wait(ENV.em)).out.split("\n").filter(Boolean)).toHaveLength(1);
    expect(w.clock.now() - t0).toBeGreaterThanOrEqual(60_000);
  });
});

describe("inbox --wait lock held output", () => {
  test("the held-wait line differs from a delivery and from the old bare word", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ inbox: { wait_minutes: 1 } }),
    );
    const clock = new FakeClock(1_000_000);
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.insertSession({
      session_id: TL,
      name: "tl:P",
      role: "tl",
      card_id: null,
      project: "P",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    const wait = async () => {
      let out = "";
      const code = await inboxCommand(
        ["--wait"],
        depsFor(
          { home, clock, env: ENV_HELD.tl },
          (t) => {
            out += t;
          },
          () => {},
        ),
      );
      return { code, out };
    };
    // Take the session's wait lock here, as a running wait would: no second wait to race.
    const dir = join(home, ".devd", "waits");
    mkdirSync(dir, { recursive: true });
    const lock = await acquireLock(
      join(dir, `${encodeURIComponent(TL)}.lock`),
      { timeoutMs: 0 },
      { clock, label: "inbox --wait" },
    );
    if (!lock.ok) throw new Error("could not take the lock");
    let held: { code: number; out: string };
    try {
      held = await wait();
    } finally {
      lock.value.release();
    }
    expect(held).toEqual({ code: 0, out: "waiting: a wait is already active; end the turn\n" });
    store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "tl:P",
      text: "hi",
    });
    const delivered = await wait();
    store.close();
    expect(delivered.code).toBe(0);
    expect(delivered.out.split("\n").filter(Boolean)).toHaveLength(1);
    expect(held.out).not.toBe(delivered.out);
    expect(held.out).not.toBe("waiting\n");
  });
});
