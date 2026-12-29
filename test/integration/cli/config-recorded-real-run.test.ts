/**
 * The real `devd config set` command as the operator, in a scratch HOME with operator.enabled on,
 * a live fake ops session and the real delivery pass. The change is one acked config-recorded row,
 * no config-changed row to em or ops, and no wake of the ops session. The test prints the run.
 */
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

const OPERATOR = "00000000-0000-4000-8000-000000000007";
const OPS = "00000000-0000-4000-8000-000000000008";
const NOW = 1_800_000_000_000;

test("the real devd config set as the operator stores a record and wakes no ops session", async () => {
  const clock = new FakeClock(NOW);
  const root = homeWith({ operator: { enabled: true }, projects: { devd: { repo: tempDir() } } });
  const home = join(root, ".devd");
  mkdirSync(join(home, "locks"));
  const opened = Store.open(join(home, "devd.db"), clock);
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
  add(OPERATOR, "operator");
  add(OPS, "ops");
  store.setSessionSecretHash(OPERATOR, hashSessionSecret("test-secret"));
  store.setIdleSince(OPS, NOW - 1000);
  const after = store.maxMessageId();

  const res = await run(["config", "set", "tick.ready_floor", "50"], {
    home: root,
    clock,
    env: {
      DEVD_ROLE: "operator",
      DEVD_SESSION_ID: OPERATOR,
      DEVD_SESSION_SECRET: "test-secret",
    },
  });
  const code = res.code;
  expect(code).toBe(0);

  const rows = store.messagesSince(after).filter((m) => m.message_kind?.startsWith("config-"));
  const typed: string[] = [];
  const runner = new StubRunner();
  runner.activity = async () => ok({ quiet_s: 1, tool_running: true });
  clock.advance(WAKE_AFTER_S * 1000 + 1000);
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
  await recoverSessionsLocked(deps, {}, null, () => true, new Set(), true);
  const unread = store.pendingMessages(["ops", OPS]).length;

  const lines = [
    `exit ${code}`,
    ...rows.map((m) => `${m.message_kind}|to ${m.to_addr}|acked ${m.acked_at !== null}`),
    `wakes of ops: ${typed.length}`,
    `unread of ops: ${unread}`,
  ];
  console.log(lines.join("\n"));

  expect(rows.map((m) => m.message_kind)).toEqual(["config-recorded"]);
  expect(rows[0]?.acked_at).not.toBeNull();
  expect(rows.some((m) => m.to_addr === "em" || m.to_addr === "ops")).toBe(false);
  expect(typed).toEqual([]);
  expect(unread).toBe(0);
});
