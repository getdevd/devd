import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function world() {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const file = join(dir, "push.json");
  writeFileSync(file, JSON.stringify({ token: "t", chat_id: "c" }));
  mkdirSync(join(dir, "locks"));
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
    started_at: clock.now(),
  });
  const sent: { text: string; replyTo?: number }[] = [];
  const deps = {
    store,
    clock,
    config: { owner_push: { transport_url: "http://owner.test" } },
    env: {},
    transport: sendOnly(async ({ text, replyTo }: { text: string; replyTo?: number }) => {
      sent.push(replyTo === undefined ? { text } : { text, replyTo });
      return ok(900);
    }),
    lockDir: join(dir, "locks"),
    warn: () => {},
  };
  await pushOwnerMessages(deps);
  let updates = 0;
  const text = (telegram: number | null) => {
    const message = store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em",
      text: "hi",
      external_id: ++updates,
    });
    store.ackMessages([message], ["em"]);
    store.appendEvent("owner.text", { update: message, message, telegram_message_id: telegram });
    return message;
  };
  const tell = (body: string, replyTo?: number) =>
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em",
      to: "owner",
      text: body,
      ...(replyTo === undefined ? {} : { reply_to: replyTo }),
    });
  return { deps, sent, text, tell, store };
}

describe("tell to the owner with an explicit reply target", () => {
  test("threads to the named older text, not the latest", async () => {
    const w = await world();
    w.text(11);
    const older = w.text(12);
    w.text(13);
    w.tell("BLOCKED: x", older);
    await pushOwnerMessages(w.deps);
    expect(w.sent).toEqual([{ text: "BLOCKED: x", replyTo: 12 }]);
  });

  test("a target with no Telegram id is sent unthreaded, not refused", async () => {
    const w = await world();
    const bare = w.text(null);
    w.tell("BLOCKED: x", bare);
    await pushOwnerMessages(w.deps);
    expect(w.sent).toEqual([{ text: "BLOCKED: x" }]);
  });

  test("a target with no owner.text event is sent unthreaded and no target is inferred", async () => {
    const w = await world();
    w.text(11);
    const plain = w.store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em",
      text: "cli",
    });
    w.tell("BLOCKED: x", plain);
    await pushOwnerMessages(w.deps);
    expect(w.sent).toEqual([{ text: "BLOCKED: x" }]);
  });

  test("a tell without a target is unthreaded as before", async () => {
    const w = await world();
    w.text(11);
    w.tell("BLOCKED: x");
    await pushOwnerMessages(w.deps);
    expect(w.sent).toEqual([{ text: "BLOCKED: x", replyTo: 11 }]);
  });

  test("the push rules still refuse a named-target message", async () => {
    const w = await world();
    const t = w.text(11);
    const id = w.tell("no tag here", t);
    await pushOwnerMessages(w.deps);
    expect(w.sent).toEqual([]);
    expect(w.store.refusedPushes().map((r) => r.reason)).toEqual(["untagged"]);
    expect(w.store.getMessage(id)?.acked_at).not.toBeNull();
  });
});
