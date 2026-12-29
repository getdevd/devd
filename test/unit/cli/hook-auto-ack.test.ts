/** Prompt hooks leave messages for the authenticated inbox and explicit ack. */

import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { HQ_SSH, HqWorld, homeWith, run, SESSION_ENV } from "../../helpers/hq-world.ts";

type Path = "local" | "worker";
const FROM = "eng:MOX-2";
const TO = "eng:MOX-1";

function world(path: Path) {
  const clock = new FakeClock(1_000_000);
  const hq = new HqWorld(clock);
  const home = path === "worker" ? homeWith({ hq: HQ_SSH }) : hq.home;
  const cli = (argv: readonly string[], env = SESSION_ENV) =>
    run(argv, {
      home,
      clock,
      env,
      ...(path === "worker" ? { transport: hq } : {}),
      stdin: "{}",
    });
  const add = (type: "message" | "ask", from: string, text: string) =>
    hq.store((s) => s.addMessage({ kind: "session-tell", type, from, to: TO, text }));
  const acked = (id: number) => hq.store((s) => s.getMessage(id)?.acked_at ?? null);
  const ackCalls = () => hq.calls.filter((c) => c.argv.includes("ack"));
  return { hq, cli, add, acked, ackCalls };
}

describe.each<Path>(["local", "worker"])("prompt messages, %s path", (path) => {
  test.each([
    ["message", FROM, "plain tell"],
    ["ask", FROM, "an ask?"],
    ["message", "owner", "owner words"],
  ] satisfies Array<["message" | "ask", string, string]>)(
    "%s from %s remains in the inbox until explicit ack",
    async (type, from, text) => {
      const w = world(path);
      const id = w.add(type, from, text);
      for (let i = 0; i < 2; i++) {
        const hook = await w.cli(["hook", "UserPromptSubmit"]);
        expect(hook.code).toBe(0);
        expect(hook.out).not.toContain(text);
        expect(w.acked(id)).toBeNull();
      }
      expect(w.ackCalls()).toHaveLength(0);
      const inbox = await w.cli(["inbox", "--peek"]);
      expect(inbox.code).toBe(0);
      expect(inbox.out).toContain(text);
      expect(w.acked(id)).toBeNull();
      expect((await w.cli(["ack", String(id)])).code).toBe(0);
      expect(w.acked(id)).not.toBeNull();
      expect((await w.cli(["inbox", "--peek"])).out).not.toContain(text);
    },
  );

  test("a bad secret cannot read or ack the pending message", async () => {
    const w = world(path);
    const id = w.add("message", FROM, "private tell");
    const bad = { ...SESSION_ENV, DEVD_SESSION_SECRET: "wrong" };
    const inbox = await w.cli(["inbox", "--peek"], bad);
    expect(inbox.code).not.toBe(0);
    expect(inbox.out).not.toContain("private tell");
    expect((await w.cli(["ack", String(id)], bad)).code).not.toBe(0);
    expect(w.acked(id)).toBeNull();
    expect((await w.cli(["inbox", "--peek"])).out).toContain("private tell");
  });
});

describe("an explicit worker ack failure", () => {
  test.each(["timeout", "refused"] satisfies Array<"timeout" | "refused">)(
    "%s leaves the message pending for retry",
    async (failure) => {
      const w = world("worker");
      const id = w.add("message", FROM, "plain tell");
      expect((await w.cli(["hook", "UserPromptSubmit"])).out).not.toContain("plain tell");
      if (failure === "timeout") {
        w.hq.failIf = (c) => (c.argv.includes("ack") ? { kind: "timeout", timeoutMs: 1 } : null);
      } else {
        w.hq.override = (c) => (c.argv.includes("ack") ? { DEVD_SESSION_ID: "nope" } : {});
      }
      expect((await w.cli(["ack", String(id)])).code).not.toBe(0);
      expect(w.acked(id)).toBeNull();
      w.hq.failIf = () => null;
      w.hq.override = () => ({});
      expect((await w.cli(["inbox", "--peek"])).out).toContain("plain tell");
      expect((await w.cli(["ack", String(id)])).code).toBe(0);
      expect(w.acked(id)).not.toBeNull();
    },
  );
});

test("a hook state update does not wait for admission and rechecks the authenticated attempt", async () => {
  const clock = new FakeClock(1_000_000);
  const hq = new HqWorld(clock);
  const dir = join(hq.home, ".devd", "locks");
  mkdirSync(dir, { recursive: true });
  hq.store((s) => s.setSessionLive(SESSION_ENV.DEVD_SESSION_ID, "waiting-in-hook"));
  const held = await acquireLock(join(dir, "spawn.lock"), { timeoutMs: 0 }, { clock });
  if (!held.ok) throw new Error("test lock unavailable");
  try {
    const wrong = await run(["hook", "Stop"], {
      home: hq.home,
      clock,
      env: { ...SESSION_ENV, DEVD_SESSION_SECRET: "wrong", DEVD_HQ_STATE: "idle" },
      stdin: "{}",
    });
    expect(wrong.err).not.toContain("gave up");
    expect(hq.store((s) => s.getSession(SESSION_ENV.DEVD_SESSION_ID)?.status)).toBe(
      "waiting-in-hook",
    );
    const result = await run(["hook", "Stop"], {
      home: hq.home,
      clock,
      env: { ...SESSION_ENV, DEVD_HQ_STATE: "idle" },
      stdin: "{}",
    });
    expect(result.err).not.toContain("gave up");
    expect(hq.store((s) => s.getSession(SESSION_ENV.DEVD_SESSION_ID)?.status)).toBe("running");
  } finally {
    held.value.release();
  }
});

test("a hook state update outlasts a tick pass that holds the lock for 20 s", async () => {
  const clock = new FakeClock(1_000_000);
  const hq = new HqWorld(clock);
  const dir = join(hq.home, ".devd", "locks");
  mkdirSync(dir, { recursive: true });
  const held = await acquireLock(join(dir, "spawn.lock"), { timeoutMs: 0 }, { clock });
  if (!held.ok) throw new Error("test lock unavailable");
  clock.timer(20_000, () => held.value.release());
  const result = await run(["hook", "Stop"], {
    home: hq.home,
    clock,
    env: { ...SESSION_ENV, DEVD_HQ_STATE: "idle" },
    stdin: "{}",
  });
  expect(result.err).not.toContain("gave up");
  expect(hq.store((s) => s.getSession(SESSION_ENV.DEVD_SESSION_ID)?.idle_since)).not.toBeNull();
});
