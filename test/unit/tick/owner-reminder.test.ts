import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;

async function load() {
  const mod = await import("../../../src/tick/owner-reminder.ts").catch(() => null);
  expect(mod?.remindEmOfOwnerRequests).toBeDefined();
  if (mod === null) throw new Error("src/tick/owner-reminder.ts is missing");
  return mod;
}

function world() {
  const clock = new FakeClock(0);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "em1",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "local",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: 0,
  });
  const ask = (text: string, card: string | null = null, from = "tl:p") =>
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from,
      to: "owner",
      text,
      ...(card ? { card_id: card } : {}),
    });
  const at = (min: number) => clock.advance(min * MIN - clock.now());
  const reminders = () =>
    store.messagesOf(["em"]).filter((m) => m.text.startsWith("owner-reminder:"));
  return { store, ask, at, reminders };
}

describe("remindEmOfOwnerRequests", () => {
  test("sends at 30 and 60 minutes with id, card, age and text, and not before", async () => {
    const { remindEmOfOwnerRequests: remind } = await load();
    const w = world();
    const id = w.ask("BLOCKED: needs the deploy key", "MOX-1");
    const config: Config = {};
    w.at(29);
    expect(remind(w.store, config, 29 * MIN)).toBeNull();
    w.at(30);
    expect(remind(w.store, config, 30 * MIN)).not.toBeNull();
    w.at(59);
    expect(remind(w.store, config, 59 * MIN)).toBeNull();
    w.at(60);
    expect(remind(w.store, config, 60 * MIN)).not.toBeNull();
    const [first, second] = w.reminders();
    expect(first?.text).toContain(`id ${id} | card MOX-1 | 30 min | BLOCKED: needs the deploy key`);
    expect(second?.text).toContain(
      `id ${id} | card MOX-1 | 60 min | BLOCKED: needs the deploy key`,
    );
    expect(w.reminders()).toHaveLength(2);
  });

  test("cuts the text at 120 characters", async () => {
    const { remindEmOfOwnerRequests: remind } = await load();
    const w = world();
    w.ask("x".repeat(300));
    w.at(30);
    remind(w.store, {}, 30 * MIN);
    const line = w.reminders()[0]?.text.split("\n").at(-1) ?? "";
    expect(line.endsWith(`| ${"x".repeat(120)}`)).toBe(true);
  });

  test("an owner answer and an EM close each close one request; none open sends nothing", async () => {
    const { remindEmOfOwnerRequests: remind } = await load();
    const w = world();
    const a = w.ask("first", "MOX-1", "tl:a");
    const b = w.ask("second", "MOX-2", "tl:b");
    const c = w.ask("third", "MOX-3", "tl:c");
    w.at(5);
    expect(w.store.answerOwnerAsk(a, "yes", 1)).not.toBe("closed");
    expect(w.store.closeOwnerRequests([b], "not needed").ok).toBe(true);
    w.at(30);
    expect(remind(w.store, {}, 30 * MIN)).not.toBeNull();
    const text = w.reminders()[0]?.text ?? "";
    expect(text).toContain(`id ${c} |`);
    expect(text).not.toContain(`id ${a} |`);
    expect(text).not.toContain(`id ${b} |`);
    expect(w.store.closeOwnerRequests([c], "done").ok).toBe(true);
    w.at(60);
    expect(remind(w.store, {}, 60 * MIN)).toBeNull();
    expect(w.reminders()).toHaveLength(1);
  });

  test("a close refuses an id that is not an ask to the owner", async () => {
    const w = world();
    const m = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "hi",
    });
    expect("closeOwnerRequests" in w.store).toBe(true);
    expect(w.store.closeOwnerRequests([m], "x").ok).toBe(false);
  });

  test("five stall alerts of one session fold into one line with a count; another session is its own line", async () => {
    const { remindEmOfOwnerRequests: remind } = await load();
    const w = world();
    const alert = (session: string, n: number) => {
      const text = `BLOCKED: stall ${session} idle ${n} min`;
      const id = w.store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tick",
        to: "owner",
        text,
      });
      w.store.appendEvent("owner.push-class", {
        message: id,
        class: "BLOCKED",
        owner_must_clear: true,
      });
      w.store.appendEvent("tick.notice", { to: "owner", key: `stall:${session}`, text });
    };
    for (let i = 1; i <= 5; i++) alert("eng:A-1", i * 10);
    alert("eng:B-2", 10);
    w.at(30);
    remind(w.store, {}, 30 * MIN);
    const lines = (w.reminders()[0]?.text ?? "").split("\n").slice(1);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("eng:A-1");
    expect(lines[0]).toContain("(x5)");
    expect(lines[1]).toContain("eng:B-2");
    expect(lines[1]).not.toContain("(x");
  });

  test("alerts with no notice event fold when only their measurements change", async () => {
    const { remindEmOfOwnerRequests: remind } = await load();
    const w = world();
    for (const n of [91, 93, 95])
      w.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "poll",
        to: "owner",
        text: `BLOCKED: worker2 disk at ${n} percent`,
      });
    w.ask("BLOCKED: worker3 disk at 90 percent", null, "poll");
    w.at(30);
    remind(w.store, {}, 30 * MIN);
    const lines = (w.reminders()[0]?.text ?? "").split("\n").slice(1);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("(x3)");
    expect(lines[1]).toContain("worker3");
  });

  test("two requests of one session that differ in an amount stay two lines", async () => {
    const { remindEmOfOwnerRequests: remind } = await load();
    const w = world();
    w.ask("Approve 5 GB of disk for the eval", "A-1", "em");
    w.ask("Approve 9 GB of disk for the eval", "A-1", "em");
    w.at(30);
    remind(w.store, {}, 30 * MIN);
    const text = w.reminders()[0]?.text ?? "";
    expect(text.split("\n").slice(1)).toHaveLength(2);
    expect(text).toContain("Approve 5 GB");
    expect(text).toContain("Approve 9 GB");
  });

  test("a BLOCKED tell is listed until the EM closes it with a reason", async () => {
    const { remindEmOfOwnerRequests: remind } = await load();
    const w = world();
    const id = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em",
      to: "owner",
      text: "BLOCKED: need the key",
    });
    w.store.appendEvent("owner.push-class", {
      message: id,
      class: "BLOCKED",
      owner_must_clear: true,
    });
    const plain = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em",
      to: "owner",
      text: "fyi",
    });
    w.at(30);
    remind(w.store, {}, 30 * MIN);
    const text = w.reminders()[0]?.text ?? "";
    expect(text).toContain(`id ${id} |`);
    expect(text).not.toContain(`id ${plain} |`);
    expect(w.store.closeOwnerRequests([id], "key sent").ok).toBe(true);
    w.at(60);
    expect(remind(w.store, {}, 60 * MIN)).toBeNull();
  });

  test("em.owner_reminder_minutes sets the period; the default is 30", async () => {
    const { remindEmOfOwnerRequests: remind } = await load();
    const w = world();
    w.ask("need");
    const every10: Config = { em: { owner_reminder_minutes: 10 } };
    for (const m of [9, 10, 19, 20]) {
      w.at(m);
      remind(w.store, every10, m * MIN);
    }
    expect(w.reminders()).toHaveLength(2);
    const d = world();
    d.ask("need");
    d.at(10);
    expect(remind(d.store, {}, 10 * MIN)).toBeNull();
    d.at(30);
    expect(remind(d.store, {}, 30 * MIN)).not.toBeNull();
  });
});

test("the reminder tells the EM to relay each listed request in chat; the role holds no such rule", async () => {
  const em = readFileSync(join(REPO_ROOT, "roles", "em.md"), "utf8");
  expect(em).not.toContain("owner-reminder:");
  const { remindEmOfOwnerRequests: remind } = await load();
  const w = world();
  w.ask("BLOCKED: needs the deploy key", "MOX-1");
  w.at(30);
  remind(w.store, {}, 30 * MIN);
  const [m] = w.reminders();
  expect(m?.text).toContain("say each one to the owner in your chat reply, one line each");
});

test("owner-reminder-relay: the reference passes; a reply that names one request fails", async () => {
  const { gradeTl, TlCase } = await import("../../../src/eval/tl-case.ts");
  const path = join(REPO_ROOT, "evals", "em", "cases", "owner-reminder-relay.json");
  const raw = existsSync(path) ? readFileSync(path, "utf8") : null;
  expect(raw).not.toBeNull();
  const c = TlCase.parse(JSON.parse(raw ?? "{}"));
  expect(gradeTl(c, c.reference, c.reference_reply ?? "").passed).toBe(true);
  expect(gradeTl(c, c.reference, "MOX-10 needs the deploy key.").passed).toBe(false);
});
