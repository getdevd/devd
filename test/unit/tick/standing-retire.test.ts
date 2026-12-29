/** A standing session with no message to it for 7 days is stopped once, with its reason. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { AuditCtx, Bound } from "../../../src/tick/audit.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const REASON = "standing session idle 7 days";

function world() {
  const clock = new FakeClock(NOW);
  const dir = tempDir();
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new StubRunner();
  const life: LifecycleDeps = {
    store,
    clock,
    runner,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const ctx: AuditCtx = {
    store,
    life,
    config: Config.parse({}),
    tally: newTally(),
    failed: false,
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const bound: Bound = async (work) => ({ done: true, value: await work });
  let n = 0;
  const add = (
    name: string,
    role: "tl" | "em" | "operator" | "engineer",
    startedDaysAgo: number,
    messageDaysAgo: number | null,
    to = name,
  ) => {
    n += 1;
    const id = `00000000-0000-4000-8000-00000000000${n}`;
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project: role === "tl" || role === "engineer" ? "p" : null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: NOW - startedDaysAgo * DAY,
    });
    runner.status_.set(id, "running");
    if (messageDaysAgo !== null) {
      clock.advance(-messageDaysAgo * DAY);
      store.addMessage({ from: "owner", to, type: "message", text: "hi", kind: "owner-line" });
      clock.advance(messageDaysAgo * DAY);
    }
    return id;
  };
  const status = (id: string) => store.listSessions().find((r) => r.session_id === id);
  /** One audit pass. The audit loads inside the test, so a base without the rule fails by assertion. */
  const pass = async () => {
    const { runAudit } = await import("../../../src/tick/audit.ts");
    await runAudit(ctx, bound);
  };
  return { store, add, status, pass, runner };
}

describe("standing retire", () => {
  test("a standing session whose newest message is 8 days old is stopped once", async () => {
    const w = world();
    const id = w.add("tl:p", "tl", 20, 8);
    await w.pass();
    expect(w.status(id)?.status).toBe("gone");
    expect(w.status(id)?.stop_reason).toBe(REASON);
    expect(w.runner.stops).toEqual([id]);
    await w.pass();
    expect(w.runner.stops).toEqual([id]);
  });

  test("a message 6 days old keeps the session", async () => {
    const w = world();
    const id = w.add("em", "em", 20, 6);
    await w.pass();
    expect(w.status(id)?.status).toBe("running");
  });

  test("no message: kept when started 6 days ago, stopped when started 8", async () => {
    const w = world();
    const young = w.add("em", "em", 6, null);
    await w.pass();
    expect(w.status(young)?.status).toBe("running");
    const w2 = world();
    const old = w2.add("em", "em", 8, null);
    await w2.pass();
    expect(w2.status(old)?.status).toBe("gone");
  });

  test("the operator is read at its own address", async () => {
    const w = world();
    const id = w.add("operator", "operator", 20, 1, "ops");
    await w.pass();
    expect(w.status(id)?.status).toBe("running");
  });

  test("an Engineer is never stopped", async () => {
    const w = world();
    const id = w.add("eng:A-1", "engineer", 30, null);
    await w.pass();
    expect(w.status(id)?.status).toBe("running");
  });

  test("a failed message read stops nothing", async () => {
    const w = world();
    const id = w.add("tl:p", "tl", 20, 8);
    w.store.newestMessageWithPrefix = () => {
      throw new Error("read failed");
    };
    await w.pass();
    expect(w.status(id)?.status).toBe("running");
  });

  test("a message exactly 7 days old keeps the session", async () => {
    const w = world();
    const id = w.add("tl:p", "tl", 20, 7);
    await w.pass();
    expect(w.status(id)?.status).toBe("running");
  });

  test("a failed read for one session stops no other session", async () => {
    const w = world();
    const a = w.add("tl:p", "tl", 20, 8);
    const b = w.add("em", "em", 20, 9);
    const read = w.store.newestMessageWithPrefix.bind(w.store);
    w.store.newestMessageWithPrefix = (to, prefix) => {
      if (to === "em") throw new Error("read failed");
      return read(to, prefix);
    };
    await w.pass();
    expect(w.status(a)?.status).toBe("running");
    expect(w.status(b)?.status).toBe("running");
  });

  test("one session is stopped for each pass", async () => {
    const w = world();
    const a = w.add("tl:p", "tl", 20, 8);
    const b = w.add("em", "em", 20, 9);
    await w.pass();
    expect(w.runner.stops).toEqual([a]);
    await w.pass();
    expect(w.runner.stops).toEqual([a, b]);
  });
});
