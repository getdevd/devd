import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedKey, verifierName } from "../../../src/core/ids.ts";
import { LogRecord } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;

function setup() {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const typed: string[] = [];
  const resumed: { id: string; spec: SessionSpec | undefined }[] = [];
  class Runner extends StubRunner {
    override async resume(ref: SessionRef, spec?: SessionSpec) {
      resumed.push({ id: ref.sessionId, spec });
      this.status_.set(ref.sessionId, "running");
      return ok(undefined);
    }
  }
  const runner = new Runner();
  runner.activity = async () => ok({ quiet_s: 100_000, tool_running: false });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
    typeInto: async (row, _text, onSubmitted) => {
      typed.push(row.session_id);
      onSubmitted?.();
      return null;
    },
  };
  const add = (id: string, name: string, role: "tl" | "em" | "engineer", card: string | null) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: card,
      project: role === "tl" ? name.slice(3) : null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: NOW - 10 * HOUR,
    });
  const tell = (to: string) =>
    store.addMessage({ kind: "session-tell", type: "message", from: "owner", to, text: "hi" });
  /** The session ids that one sweep reads, in order. */
  const sweep = async (only: string | null = null) => {
    const seen = new Set<string>();
    const known = new Set(store.listSessions().map((r) => r.session_id));
    const orig = store.getSession.bind(store);
    const spy = spyOn(store, "getSession");
    spy.mockImplementation((id: string) => {
      if (known.has(id)) seen.add(id);
      return orig(id);
    });
    await recoverSessionsLocked(deps, {}, only);
    spy.mockRestore();
    return seen;
  };
  return { store, deps, runner, resumed, typed, add, tell, sweep };
}

describe("the recovery sweep visits", () => {
  test("only sessions that can need something", async () => {
    const t = setup();
    for (let i = 0; i < 500; i++) {
      t.add(`old-${i}`, `eng:O-${i}`, "engineer", null);
      t.store.recordSessionExit(`old-${i}`, "done");
    }
    t.add("idle-eng", "eng:I-1", "engineer", "I-1");
    t.runner.status_.set("idle-eng", "running");
    t.store.setIdleSince("idle-eng", NOW - 1000);
    t.tell("eng:I-1");
    t.add("live-tl", "tl:live", "tl", null);
    t.runner.status_.set("live-tl", "running");
    t.add("stopped-tl", "tl:stopped", "tl", null);
    t.store.recordSessionExit("stopped-tl", "stop");
    t.add("crashed-tl", "tl:crashed", "tl", null);
    t.store.recordSessionExit("crashed-tl", null);
    t.add("ended-tl", "tl:ended", "tl", null);
    t.store.recordSessionExit("ended-tl", "done");
    t.tell("tl:ended");

    const seen = await t.sweep();
    expect([...seen].sort()).toEqual(
      ["crashed-tl", "ended-tl", "idle-eng", "live-tl", "stopped-tl"].sort(),
    );
    const ids = t.resumed.map((r) => r.id).sort();
    expect(ids).toEqual(["crashed-tl", "ended-tl"]);
    expect(t.typed).toEqual(["idle-eng"]);
  });

  test("an ended session once a message to its id, name or role waits", async () => {
    const t = setup();
    const ids = ["by-id", "by-name", "by-role"];
    t.add("by-id", "tl:id", "tl", null);
    t.add("by-name", "tl:name", "tl", null);
    // A verifier owns `ver:<card>` as its role address, not its own name.
    t.store.insertSession({
      session_id: "by-role",
      name: "eng:V-1",
      role: "engineer",
      verifier: true,
      card_id: "V-1",
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: NOW - 10 * HOUR,
    });
    for (const id of ids) t.store.recordSessionExit(id, "done");
    expect([...(await t.sweep())]).toEqual([]);
    const sends: [string, string][] = [
      ["by-id", "by-id"],
      ["by-name", "tl:name"],
      ["by-role", verifierName(storedKey("V-1"))],
    ];
    for (const [id, to] of sends) {
      t.tell(to);
      expect([...(await t.sweep())]).toContain(id);
    }
  });

  test("a named session with no message is still visited", async () => {
    const t = setup();
    t.add("x", "tl:x", "tl", null);
    t.store.recordSessionExit("x", "done");
    expect([...(await t.sweep("x"))]).toEqual(["x"]);
    expect([...(await t.sweep("tl:x"))]).toEqual(["x"]);
  });

  test("an ended Engineer of a Done card still acks a new message", async () => {
    const t = setup();
    t.add("e", "eng:D-1", "engineer", "D-1");
    t.store.recordSessionExit("e", "done");
    t.store.appendEvent("card.done", { card: "D-1", session: "e" });
    t.store.setCardStage("D-1", "todo", "done", "test");
    expect([...(await t.sweep())]).toEqual([]);
    const id = t.tell("eng:D-1");
    expect([...(await t.sweep())]).toEqual(["e"]);
    expect(t.store.getMessage(id)?.acked_at).not.toBeNull();
  });

  test("a visit with no waiting message reads no pointers", async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) {
      t.add(`s-${i}`, `eng:P-${i}`, "engineer", `P-${i}`);
      t.store.recordSessionExit(`s-${i}`, i % 2 === 0 ? "stop" : "blocked");
    }
    t.add("tl-s", "tl:s", "tl", null);
    t.store.recordSessionExit("tl-s", "stop");
    const spy = spyOn(t.store, "pointers");
    expect([...(await t.sweep())].length).toBe(6);
    expect(spy).not.toHaveBeenCalled();
    t.tell("eng:P-0");
    await t.sweep();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  test("the sweep record names the devd version that ran it", () => {
    const record = { kind: "recovery_sweep", addresses: 2978, visited: 108 };
    expect(LogRecord.safeParse({ ...record, version: "0.9.2" }).success).toBe(true);
    expect(LogRecord.safeParse(record).success).toBe(false);
  });
});
