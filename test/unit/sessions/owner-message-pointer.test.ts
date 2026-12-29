import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;
const POINTER = "message.pointer-pushed";
const EM = "s-em";

/** An idle live EM; no owner.push-start event exists. */
function setup(withEm = true) {
  const home = homeWith({});
  const clock = new FakeClock(NOW);
  const path = join(home, ".devd/devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const typed: string[] = [];
  const runner = new StubRunner();
  runner.activity = async () => ok({ quiet_s: 1, tool_running: true });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    typeInto: async (_row, text, onSubmitted) => {
      typed.push(text);
      onSubmitted?.();
      return null;
    },
  };
  if (withEm)
    store.insertSession({
      session_id: EM,
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: NOW - 10 * HOUR,
    });
  if (withEm) store.setIdleSince(EM, NOW - 1000);
  return { store, deps, clock, typed, path, home };
}

const pass = async (t: ReturnType<typeof setup>) => {
  await recoverSessionsLocked(t.deps, {}, null, () => true, new Set(), true);
};

/** Sends \`devd tell owner\` through the command and returns the stored message id. */
async function tell(t: ReturnType<typeof setup>): Promise<number> {
  const res = await run(["tell", "owner", "BLOCKED pointer check"], {
    home: t.home,
    clock: t.clock,
  });
  expect(res.err).toBe("");
  expect(res.code).toBe(0);
  const last = t.store.maxMessageId();
  expect(t.store.getMessage(last)?.to_addr).toBe("owner");
  return last;
}

describe("a message to owner reaches the EM session", () => {
  test("gets a pointer that names its id", async () => {
    const t = setup();
    const id = await tell(t);
    t.clock.advance(301_000);
    await pass(t);
    expect(t.typed).toHaveLength(1);
    expect(t.typed[0]).toContain(String(id));
    expect(t.store.eventsOfKind(POINTER).map((e) => e.data.message)).toEqual([id]);
  });

  test("the EM's ack stops pointers and survives a reopen", async () => {
    const t = setup();
    const id = await tell(t);
    t.clock.advance(301_000);
    await pass(t);
    expect(t.store.ackMessages([id], ["em", EM]).ok).toBe(true);
    t.store.close();
    const again = Store.open(t.path, t.clock);
    if (!again.ok) throw new Error(again.error.kind);
    const deps = { ...t.deps, store: again.value };
    for (let i = 0; i < 2; i++) {
      t.clock.advance(301_000);
      await recoverSessionsLocked(deps, {}, null, () => true, new Set(), true);
    }
    expect(again.value.eventsOfKind(POINTER)).toHaveLength(1);
    expect(again.value.getMessage(id)?.acked_at).not.toBeNull();
  });

  test("with no EM session it stays unacked and is listed", async () => {
    const t = setup(false);
    const id = await tell(t);
    t.clock.advance(301_000);
    await pass(t);
    expect(t.typed).toEqual([]);
    expect(t.store.getMessage(id)?.acked_at).toBeNull();
    const res = await run(["inbox", "--json"], { home: t.home, clock: t.clock });
    expect(res.err).toBe("");
    expect(JSON.parse(res.out).messages.map((m: { id: number }) => m.id)).toContain(id);
  });
});
