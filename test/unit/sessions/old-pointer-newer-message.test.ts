import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;
const POINTER = "message.pointer-pushed";
const DRAFT = "prompt holds a draft";

type Mode = "idle" | "stalled" | "gone";

/** An EM with an old unanswered message that had a pointer, and a newer message. */
function setup(mode: Mode, newer = true) {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const typed: string[] = [];
  const resumed: SessionSpec[] = [];
  class Runner extends StubRunner {
    override async sendKeys(
      _s?: SessionRef,
      keys?: { readonly text: string } | "Enter" | "Escape" | "Down" | "Up",
    ) {
      pane.writes.push(typeof keys === "string" ? keys : (keys?.text ?? ""));
      return ok(undefined);
    }
    override async resume(ref: SessionRef, spec?: SessionSpec) {
      if (spec !== undefined) resumed.push(spec);
      this.status_.set(ref.sessionId, "running");
      return ok(undefined);
    }
  }
  const runner = new Runner();
  // A session that was just resumed shows fresh output.
  runner.activity = async () =>
    ok({ quiet_s: resumed.length > 0 ? 1 : 100_000, tool_running: false });
  // The input box: its draft bytes, and every write that reached the pane.
  const writes: string[] = [];
  const pane = { draft: "", writes };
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
    typeInto: async (_row, text, onSubmitted) => {
      if (pane.draft !== "") return DRAFT;
      // The resumed model is processing its first message, not accepting another pointer.
      if (resumed.length > 0) return "session is busy";
      pane.writes.push(text);
      typed.push(text);
      onSubmitted?.();
      return null;
    },
  };
  store.insertSession({
    session_id: "s-em",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: NOW - 10 * HOUR,
  });
  runner.status_.set("s-em", "running");
  if (mode === "idle") store.setIdleSince("s-em", NOW - 1000);
  const old = store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p",
    to: "em",
    text: "OLDTEXT",
  });
  store.appendEvent(POINTER, { message: old });
  // Both messages are older than the wake delay.
  clock.advance(HOUR);
  const fresh = newer
    ? store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tl:p",
        to: "em",
        text: "NEWTEXT",
      })
    : null;
  clock.advance(HOUR);
  if (mode === "gone") store.recordSessionExit("s-em", "wall-time");
  return { store, deps, clock, typed, resumed, runner, old, fresh, pane };
}

const pass = async (t: ReturnType<typeof setup>) => {
  await recoverSessionsLocked(t.deps);
};

/** Pointers typed and resumes started so far. */
const sent = (t: ReturnType<typeof setup>) => t.typed.length + t.resumed.length;

const liveModes: Mode[] = ["idle", "stalled"];
for (const mode of liveModes) {
  describe(`a live ${mode} session with an old pointed message`, () => {
    test("one pass reaches the old and the newer message, and a second pass sends nothing", async () => {
      const t = setup(mode);
      await pass(t);
      expect(sent(t)).toBe(1);
      const text = mode === "idle" ? t.typed[0] : t.resumed[0]?.firstMessage;
      if (mode === "idle")
        expect(text).toBe(`devd: new messages ${t.old}, ${t.fresh} from tl:p; run devd inbox`);
      else {
        expect(text).toContain(`id ${t.fresh}:`);
        expect(text).toContain(`id ${t.old}:`);
        expect(text).toContain("devd acked these messages");
      }
      await pass(t);
      expect(sent(t)).toBe(1);
    });

    test("with only the old message, a pass reaches it again, and a second pass sends nothing", async () => {
      const t = setup(mode, false);
      await pass(t);
      expect(sent(t)).toBe(1);
      await pass(t);
      expect(sent(t)).toBe(1);
    });
  });
}

describe("a message older than a later pointer", () => {
  test("is still reached after that pointed message is acked", async () => {
    const t = setup("idle", false);
    const between = t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "BETWEEN",
    });
    const last = t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "LAST",
    });
    t.store.appendEvent(POINTER, { message: last });
    t.store.ackMessages([last], ["em"]);
    t.clock.advance(301_000);
    await pass(t);
    expect(sent(t)).toBe(1);
    expect(t.typed[0]).toContain(String(t.old));
    expect(t.store.pendingMessages(["em"]).map((m) => m.id)).toContain(between);
  });
});

describe("a live idle session with a draft", () => {
  test("gets no write and no resume; the newer message follows once the draft clears", async () => {
    const t = setup("idle");
    t.pane.draft = "half-typed reply";
    await pass(t);
    await pass(t);
    expect(sent(t)).toBe(0);
    expect(t.pane.writes).toEqual([]);
    expect(t.pane.draft).toBe("half-typed reply");
    expect(t.store.eventsOfKind(POINTER).map((e) => e.data.message)).toEqual([t.old]);
    // The tell about the em session is stored at em, so it is a message of the session too:
    // only the tell for a message that a TL sent counts here.
    expect(
      t.store
        .eventsOfKind("message.draft-told")
        .filter((e) => t.store.getMessage(Number(e.data.message))?.from_addr === "tl:p"),
    ).toHaveLength(1);
    t.pane.draft = "";
    await pass(t);
    await pass(t);
    expect(t.typed).toHaveLength(1);
    expect(t.typed[0]).toContain(String(t.old));
    expect(t.resumed).toHaveLength(0);
  });
});

describe("a gone session with an old pointed message", () => {
  test("one pass resumes it once with the old and the newer message", async () => {
    const t = setup("gone");
    await pass(t);
    expect(t.resumed).toHaveLength(1);
    expect(t.resumed[0]?.firstMessage).toContain("NEWTEXT");
    expect(t.resumed[0]?.firstMessage).toContain("OLDTEXT");
    await pass(t);
    expect(sent(t)).toBe(1);
  });

  test("with only the old message, a pass resumes it once", async () => {
    const t = setup("gone", false);
    await pass(t);
    expect(sent(t)).toBe(1);
    expect(t.resumed).toHaveLength(1);
    expect(t.resumed[0]?.firstMessage).toContain("OLDTEXT");
  });
});
