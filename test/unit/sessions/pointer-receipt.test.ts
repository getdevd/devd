import { describe, expect, test } from "bun:test";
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

const HOUR = 3_600_000;
const NOW = 100 * HOUR;
const STEP = WAKE_AFTER_S * 1000 + 1000;
const POINTER = "message.pointer-pushed";
const EXHAUSTED = "message.pointer-exhausted";

type Role = "tl" | "em" | "engineer";
const NAMES: Record<Role, string> = { tl: "tl:p", em: "em", engineer: "eng:A-1" };

/** An idle live session of `role` and a typing fake that records the pointer text. */
function setup(
  role: Role = "em",
  opts: { idle?: boolean; busy?: boolean; status?: "running" | "gone"; home?: string } = {},
) {
  const clock = new FakeClock(NOW);
  const opened = Store.open(
    join(opts.home ?? tempDir(), opts.home === undefined ? "devd.db" : ".devd/devd.db"),
    clock,
  );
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
      if (opts.busy) return "session is busy";
      typed.push(text);
      onSubmitted?.();
      return null;
    },
  };
  const name = NAMES[role];
  store.insertSession({
    session_id: "s-1",
    name,
    role,
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: opts.status ?? "running",
    started_at: NOW - 10 * HOUR,
  });
  if (opts.idle !== false) store.setIdleSince("s-1", NOW - 1000);
  let sent = 0;
  const send = (to = name) =>
    store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to,
      text: `x${++sent}`,
    });
  const pass = async () => {
    await recoverSessionsLocked(deps, {}, null, () => true, new Set(), true);
  };
  // A notice of devd's own code to the owner is stored at em, so only the sent lines count.
  const pointed = () =>
    store
      .eventsOfKind(POINTER)
      .map((e) => e.data.message)
      .filter((id) => store.getMessage(Number(id))?.from_addr === "owner");
  const pending = () =>
    store
      .pendingMessages([name, "s-1"])
      .filter((m) => m.from_addr === "owner")
      .map((m) => m.id);
  const notices = () => store.eventsOfKind(EXHAUSTED).map((e) => e.data.message);
  // A pass after the spacing and the hourly limit have both run out.
  const later = async () => {
    clock.advance(HOUR + 1000);
    await pass();
  };
  return { store, clock, typed, name, send, pass, later, pointed, pending, notices };
}

describe("a pointer is a receipt, not a completion", () => {
  test("a pointer for a newer acked message hides no older unacked one", async () => {
    const t = setup();
    const a = t.send();
    const b = t.send();
    const c = t.send();
    t.store.appendEvent(POINTER, { message: c });
    t.store.ackMessages([c], [t.name]);
    expect(t.pending()).toEqual([a, b]);
    t.clock.advance(STEP);
    await t.pass();
    expect(t.pointed()).toEqual([c, a]);
    expect(t.typed[0]).toContain(String(a));
  });

  test("acked messages get no pointer", async () => {
    const t = setup();
    const a = t.send();
    const b = t.send();
    t.store.ackMessages([a, b], [t.name]);
    await t.pass();
    t.clock.advance(STEP);
    await t.pass();
    expect(t.typed).toEqual([]);
    expect(t.pending()).toEqual([]);
  });

  test("pointers are spaced by WAKE_AFTER_S and a message gets at most three", async () => {
    const t = setup();
    const a = t.send();
    await t.pass();
    expect(t.pointed()).toEqual([a]);
    t.clock.advance(STEP - 2000);
    await t.pass();
    expect(t.pointed()).toEqual([a]);
    t.clock.advance(2000);
    await t.pass();
    expect(t.pointed()).toEqual([a, a]);
    t.clock.advance(STEP);
    await t.pass();
    expect(t.pointed()).toEqual([a, a, a]);
    expect(t.notices()).toEqual([]);
    t.clock.advance(STEP);
    await t.pass();
    t.clock.advance(2 * HOUR);
    await t.pass();
    expect(t.pointed()).toEqual([a, a, a]);
    expect(t.pending()).toEqual([a]);
    expect(t.notices()).toEqual([a]);
    expect(
      t.store.pendingMessages([t.name]).filter((m) => m.text.includes("not acked")),
    ).toHaveLength(1);
  });

  test("three pointers for acked messages do not block a pointer for a new message", async () => {
    const t = setup();
    const ids = [t.send(), t.send(), t.send()];
    for (const id of ids) {
      t.store.appendEvent(POINTER, { message: id });
      t.store.ackMessages([id], [t.name]);
      t.clock.advance(STEP);
    }
    const d = t.send();
    await t.pass();
    expect(t.pointed()).toEqual([...ids, d]);
  });

  test("a newer message does not reset the count of an older one", async () => {
    const t = setup();
    const a = t.send();
    t.store.appendEvent(POINTER, { message: a });
    t.clock.advance(STEP);
    t.store.appendEvent(POINTER, { message: a });
    t.clock.advance(STEP - 2000);
    const d = t.send();
    await t.pass();
    expect(t.pointed()).toEqual([a, a]);
    expect(t.typed).toEqual([]);
    t.clock.advance(2000);
    await t.pass();
    // The pointer names the older message a, not d, and d counts none.
    expect(t.pointed()).toEqual([a, a, a]);
    expect(t.typed[0]).toContain(String(a));
    expect(t.pending()).toEqual([a, d]);
    await t.later();
    expect(t.pointed()).toEqual([a, a, a, d]);
    expect(t.notices()).toEqual([a]);
    t.store.ackMessages([d], [t.name]);
    await t.later();
    expect(t.pointed()).toEqual([a, a, a, d]);
    expect(t.pending()).toEqual([a]);
  });

  test("a pointer counts only for the message it names", async () => {
    const t = setup();
    const a = t.send();
    const b = t.send();
    const c = t.send();
    t.store.appendEvent(POINTER, { message: c });
    t.store.ackMessages([c], [t.name]);
    for (let i = 0; i < 6; i++) await t.later();
    expect(t.pointed()).toEqual([c, a, a, a, b, b, b]);
    await t.later();
    expect(t.pointed()).toEqual([c, a, a, a, b, b, b]);
    expect(t.notices().sort()).toEqual([a, b]);
    expect(t.pending()).toEqual([a, b]);
    t.store.ackMessages([a, b], [t.name]);
    await t.later();
    expect(t.pointed()).toEqual([c, a, a, a, b, b, b]);
  });

  test("another addressee's messages and pointers change nothing", async () => {
    const t = setup();
    const a = t.send();
    const b = t.send();
    const other = t.send("tl:other");
    // Three recent pointers for the other addressee, naming a newer id than a or b.
    for (let i = 0; i < 3; i++) t.store.appendEvent(POINTER, { message: other });
    t.store.appendEvent(POINTER, { message: b });
    t.store.ackMessages([b], [t.name]);
    t.clock.advance(STEP);
    await t.pass();
    expect(t.typed).toHaveLength(1);
    expect(t.typed[0]).toContain(String(a));
    expect(t.pending()).toEqual([a]);
    expect(t.notices()).toEqual([]);
    expect(t.pointed()).toEqual([other, other, other, b, a]);
  });

  const ROLES: Role[] = ["tl", "em", "engineer"];
  for (const role of ROLES) {
    for (const by of ["name", "session id"]) {
      test(`a stranded message is reached for a ${role} addressed by ${by}`, async () => {
        const t = setup(role);
        const a = t.send(by === "name" ? t.name : "s-1");
        const b = t.send(by === "name" ? t.name : "s-1");
        t.store.appendEvent(POINTER, { message: b });
        t.store.ackMessages([b], ["s-1", t.name]);
        t.clock.advance(STEP);
        await t.pass();
        expect(t.typed).toHaveLength(1);
        expect(t.typed[0]).toContain(String(a));
        await t.later();
        await t.later();
        await t.later();
        expect(t.pointed()).toEqual([b, a, a, a]);
        expect(t.notices()).toEqual([a]);
        expect(t.pending()).toEqual([a]);
      });
    }
  }

  test("a busy session gets no pointer", async () => {
    const t = setup("em", { idle: false, busy: true });
    t.send();
    t.clock.advance(STEP);
    await t.pass();
    expect(t.typed).toEqual([]);
  });

  test("devd inbox lists every unacked message through the whole wake sequence", async () => {
    const home = homeWith({});
    const t = setup("em", { home });
    t.store.setSessionSecretHash("s-1", hashSessionSecret("test-secret"));
    const env = { DEVD_SESSION_ID: "s-1", DEVD_SESSION_SECRET: "test-secret", DEVD_ROLE: "em" };
    const inbox = async () => {
      const res = await run(["inbox", "--json", "--peek"], { home, clock: t.clock, env });
      expect(res.err).toBe("");
      // A notice of devd's own code to the owner is stored at em, so only the sent lines count.
      return JSON.parse(res.out)
        .messages.filter(
          (m: { from?: string; from_addr?: string }) => (m.from ?? m.from_addr) === "owner",
        )
        .map((m: { id: number }) => m.id);
    };
    const a = t.send();
    const b = t.send();
    const c = t.send();
    t.store.appendEvent(POINTER, { message: c });
    t.store.ackMessages([c], [t.name]);
    expect(await inbox()).toEqual([a, b]);
    for (let i = 0; i < 6; i++) {
      await t.later();
      expect(await inbox()).toEqual([a, b]);
    }
    expect(t.pointed()).toEqual([c, a, a, a, b, b, b]);
    await t.later();
    expect(t.pointed()).toEqual([c, a, a, a, b, b, b]);
    expect(t.notices().sort()).toEqual([a, b]);
    expect(
      t.store.pendingMessages([t.name]).filter((m) => m.text.includes("not acked")),
    ).toHaveLength(2);
    expect(await inbox()).toEqual([a, b]);
    await t.later();
    expect(t.notices()).toHaveLength(2);
    t.store.ackMessages([a, b], [t.name]);
    expect(await inbox()).toEqual([]);
    await t.later();
    expect(t.pointed()).toEqual([c, a, a, a, b, b, b]);
  });
});
