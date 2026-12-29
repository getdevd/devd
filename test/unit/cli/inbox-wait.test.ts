import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inboxCommand } from "../../../src/cli/messages.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { depsFor, HQ_SSH } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TL = "11111111-1111-4111-8111-111111111111";
const EM = "22222222-2222-4222-8222-222222222222";
const SEC = 1_000;
const MIN = 60 * SEC;

/** A fake clock that calls `onSleep` before each sleep, so a test can act during the wait. */
class WaitClock extends FakeClock {
  onSleep: () => void | Promise<void> = () => {};
  override async sleep(ms: number): Promise<void> {
    await this.onSleep();
    return super.sleep(ms);
  }
}

const TL_ENV = {
  DEVD_SESSION_SECRET: "test-secret",
  DEVD_SESSION_ID: TL,
  DEVD_ROLE: "tl",
  DEVD_PROJECT: "P",
};

function world(config: object = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new WaitClock(1_000_000);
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
  let sent = 0;
  const send = (from: string, to: string, text = `hi${++sent}`) =>
    store.addMessage({ kind: "session-tell", type: "message", from, to, text, urgency: "low" });
  const wait = async (env: Record<string, string> = TL_ENV) => {
    let out = "";
    let err = "";
    const code = await inboxCommand(
      ["--wait"],
      depsFor(
        { home, clock, env },
        (t) => {
          out += t;
        },
        (t) => {
          err += t;
        },
      ),
    );
    return { code, out, err };
  };
  const t0 = clock.now();
  return { home, clock, store, send, wait, elapsed: () => clock.now() - t0 };
}

const unacked = (w: ReturnType<typeof world>) =>
  w.store.pendingMessages([TL, "tl:P"]).map((m) => m.id);

describe("devd inbox --wait", () => {
  test("a stored owner message ends the wait within 2 s with one line", async () => {
    const w = world();
    const id = w.send("owner", "tl:P");
    const res = await w.wait();
    expect(res.code).toBe(0);
    expect(res.out.split("\n").filter(Boolean)).toHaveLength(1);
    expect(res.err).toBe("");
    expect(w.elapsed()).toBeLessThanOrEqual(2 * SEC);
    expect(unacked(w)).toEqual([id]);
    w.store.close();
  });

  test("an owner message stored at 10 s ends the wait by 12 s and stays unacked", async () => {
    const w = world();
    let id = 0;
    w.clock.onSleep = () => {
      if (id === 0 && w.elapsed() >= 10 * SEC) id = w.send("owner", "tl:P");
    };
    const res = await w.wait();
    expect(res.out.split("\n").filter(Boolean)).toHaveLength(1);
    expect(w.elapsed()).toBeGreaterThanOrEqual(10 * SEC);
    expect(w.elapsed()).toBeLessThanOrEqual(12 * SEC);
    expect(unacked(w)).toEqual([id]);
    w.store.close();
  });

  test("it counts the deliverable messages of the caller only", async () => {
    const w = world();
    const a = w.send("owner", "tl:P");
    const b = w.send("owner", TL);
    const acked = w.send("owner", "tl:P");
    expect(w.store.ackMessages([acked], [TL, "tl:P"]).ok).toBe(true);
    w.send("eng:A-1", "tl:P");
    w.send("owner", "em");
    const res = await w.wait();
    // The output lists every pending message of the caller: a, b and the held one.
    expect(res.out.split("\n").filter(Boolean)).toHaveLength(3);
    expect(unacked(w).filter((i) => i === a || i === b)).toEqual([a, b]);
    expect(w.store.getMessage(acked)?.acked_at).not.toBeNull();
    expect(unacked(w)).toHaveLength(3);
    w.store.close();
  });

  test("a non-owner message to a TL waits for the batch window", async () => {
    const w = world();
    w.send("eng:A-1", "tl:P");
    const res = await w.wait();
    expect(res.out.split("\n").filter(Boolean)).toHaveLength(1);
    expect(w.elapsed()).toBeGreaterThanOrEqual(10 * MIN);
    expect(w.elapsed()).toBeLessThanOrEqual(10 * MIN + 2 * SEC);
    w.store.close();
  });

  test("an owner message ends the wait inside the batch window", async () => {
    const w = world();
    w.send("eng:A-1", "tl:P");
    let sent = false;
    w.clock.onSleep = () => {
      if (!sent && w.elapsed() >= 3 * MIN) {
        sent = true;
        w.send("owner", "tl:P");
      }
    };
    const res = await w.wait();
    // The held message rides with the owner's.
    expect(res.out.split("\n").filter(Boolean)).toHaveLength(2);
    expect(w.elapsed()).toBeGreaterThanOrEqual(3 * MIN);
    expect(w.elapsed()).toBeLessThanOrEqual(3 * MIN + 2 * SEC);
    w.store.close();
  });

  test("without inbox.wait_minutes the wait has no limit", async () => {
    const w = world();
    const DAY = 24 * 60 * MIN;
    let reached = false;
    w.clock.onSleep = () => {
      if (!reached && w.elapsed() >= DAY) {
        reached = true;
        w.send("owner", "tl:P");
      }
    };
    const res = await w.wait();
    expect(reached).toBe(true);
    expect(res.out.split("\n").filter(Boolean)).toHaveLength(1);
    w.store.close();
  });

  test("inbox.wait_minutes 50 ends an empty wait at 50 minutes with no messages", async () => {
    const w = world({ inbox: { wait_minutes: 50 } });
    const res = await w.wait();
    expect(res).toEqual({ code: 0, out: "no messages\n", err: "" });
    expect(w.elapsed()).toBeGreaterThanOrEqual(50 * MIN);
    expect(w.elapsed()).toBeLessThanOrEqual(50 * MIN + SEC);
    w.store.close();
  });

  test("an acked message does not end the wait", async () => {
    const w = world({ inbox: { wait_minutes: 1 } });
    const id = w.send("owner", "tl:P");
    expect(w.store.ackMessages([id], [TL, "tl:P"]).ok).toBe(true);
    const res = await w.wait();
    expect(res.out).toBe("no messages\n");
    expect(w.elapsed()).toBeGreaterThanOrEqual(MIN);
    w.store.close();
  });

  test("a second wait for the same session prints waiting; another session waits on its own", async () => {
    const w = world();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let sleeping: () => void = () => {};
    const inSleep = new Promise<void>((r) => {
      sleeping = r;
    });
    w.clock.onSleep = async () => {
      sleeping();
      await gate;
    };
    let firstDone = false;
    const first = w.wait().then((r) => {
      firstDone = true;
      return r;
    });
    try {
      await Promise.race([inSleep, first]);
      expect(firstDone).toBe(false);
      w.clock.onSleep = () => {};
      const second = await w.wait();
      expect(second).toEqual({
        code: 0,
        out: "waiting: a wait is already active; end the turn\n",
        err: "",
      });
      // The EM is another session: its wait runs at once.
      w.send("owner", "em");
      const other = await w.wait({
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: EM,
        DEVD_ROLE: "em",
      });
      expect(other.out.split("\n").filter(Boolean)).toHaveLength(1);
      w.send("owner", "tl:P");
      release();
      expect((await first).out.split("\n").filter(Boolean)).toHaveLength(1);
      // The lock is free again after the first wait ends.
      expect((await w.wait()).out.split("\n").filter(Boolean)).toHaveLength(1);
    } finally {
      // After a failed assertion the first wait must still end: free its gate and give it a message.
      release();
      w.send("owner", "tl:P");
      await first;
      w.store.close();
    }
  }, 2_000);

  test("on a worker it exits 1, prints the error and leaves no lock file", async () => {
    const w = world({ hq: HQ_SSH });
    const res = await w.wait();
    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toContain("worker");
    expect(existsSync(join(w.home, ".devd", "waits"))).toBe(false);
    w.store.close();
  });
});
