/** An operator's `devd config set` is a record: it moves to no session and wakes none. */
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { WAKE_AFTER_S } from "../../../src/sessions/wake.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 360_000_000;
const OPERATOR = "00000000-0000-4000-8000-000000000007";
const OPS = "00000000-0000-4000-8000-000000000008";

function world() {
  const clock = new FakeClock(NOW);
  const home = homeWith({
    operator: { enabled: true },
    projects: { devd: { repo: tempDir() } },
  });
  mkdirSync(join(home, ".devd", "locks"));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const add = (id: string, name: string) =>
    store.insertSession({
      session_id: id,
      name,
      role: "operator",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  // The caller is the operator; the fake live ops session is idle and reads its address `ops`.
  add(OPERATOR, "operator");
  add(OPS, "ops");
  store.setSessionSecretHash(OPERATOR, hashSessionSecret("test-secret"));
  store.setIdleSince(OPS, NOW - 1000);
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
  const set = (key: string, value: string) =>
    run(["config", "set", key, value], {
      home,
      clock,
      env: {
        DEVD_ROLE: "operator",
        DEVD_SESSION_ID: OPERATOR,
        DEVD_SESSION_SECRET: "test-secret",
      },
    });
  return { store, clock, deps, typed, set };
}

test("an operator's setting change is one acked config-recorded row and wakes no one", async () => {
  const w = world();
  const after = w.store.maxMessageId();
  expect((await w.set("tick.ready_floor", "50")).code).toBe(0);
  const rows = w.store.messagesSince(after).filter((m) => m.message_kind?.startsWith("config-"));
  expect(rows.map((m) => m.message_kind)).toEqual(["config-recorded"]);
  expect(rows[0]?.acked_at).not.toBeNull();
  expect(rows.some((m) => m.to_addr === "em" || m.to_addr === "ops")).toBe(false);
  w.clock.advance(WAKE_AFTER_S * 1000 + 1000);
  await recoverSessionsLocked(w.deps, {}, null, () => true, new Set(), true);
  expect(w.typed).toEqual([]);
  expect(w.store.pendingMessages(["ops", OPS])).toEqual([]);
});
