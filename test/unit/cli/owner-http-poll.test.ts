import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeOwnerHttp } from "../../helpers/fake-owner-http.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const EM = "00000000-0000-4000-8000-000000000001";
const ENG = "00000000-0000-4000-8000-000000000002";

/** An EM at its prompt: the pane shows the box with whatever was typed, and Enter empties it. */
class EmRunner extends StubRunner {
  readonly typed: string[] = [];
  #draft = "";
  override async activity() {
    return ok({ quiet_s: 30, tool_running: false });
  }
  override async sendKeys(
    _s: unknown,
    keys: { readonly text: string } | "Enter" | "Escape" | "Down" | "Up",
  ) {
    if (typeof keys === "object") {
      this.typed.push(keys.text);
      this.#draft = keys.text.replace(/\s+/g, " ");
    } else if (keys === "Enter") this.#draft = "";
    return ok(undefined);
  }
  override async pane() {
    const rule = "\u2500".repeat(20);
    return ok(`${rule}\n\u276F ${this.#draft}\n${rule}\n`);
  }
}

/** An owner transport over HTTP, a store, and real `devd poll` passes over them. */
function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd", "locks"), { recursive: true });
  const owner = new FakeOwnerHttp();
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      owner_push: { transport_url: owner.url, blocker_reminder_minutes: 30 },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(NOW);
  const open = () => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const store = open();
  const session = (id: string, name: string, role: "em" | "engineer", card: string | null) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: card,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: home,
      status: "running",
      started_at: NOW - 1000,
    });
  session(EM, "em", "em", null);
  session(ENG, "eng:A-1", "engineer", "A-1");
  store.setIdleSince(EM, NOW);
  const runner = new EmRunner();
  runner.status_.set(EM, "running");
  store.recordSessionExit(ENG, "blocked");
  const never = (what: string) => () => {
    throw new Error(`${what} must not run`);
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: never("code host"),
    readStdin: async () => "",
    ownerFetch: owner.fetch,
  };
  const poll = () => main(["poll"], deps);
  return { owner, store, clock, poll, open, runner, deps };
}

const ask = (w: ReturnType<typeof world>, text = "BLOCKED: A-1 needs a key") =>
  w.store.addMessage({ kind: "session-ask", type: "ask", from: "em", to: "owner", text });

describe("owner stages over the HTTP transport, through real poll passes", () => {
  test("a new ask is sent once over two passes", async () => {
    const w = world();
    await w.poll();
    ask(w);
    await w.poll();
    await w.poll();
    expect(w.owner.sent.filter((s) => s.text.includes("needs a key"))).toHaveLength(1);
    w.owner.stop();
  });

  test("a reply that names its delivery is stored and delivered to the ask", async () => {
    const w = world();
    await w.poll();
    const id = ask(w);
    await w.poll();
    const delivery = w.owner.deliveryOf("BLOCKED: A-1 needs a key");
    if (delivery === undefined) throw new Error("the ask was not sent");
    w.owner.post("use key 7", delivery);
    await w.poll();
    const answers = w.store.messagesOf(["owner"]).filter((m) => m.reply_to === id);
    expect(answers.map((m) => m.text)).toEqual(["use key 7"]);
    // The answer is addressed to the asking session and waits in its inbox.
    expect(answers.map((m) => m.to_addr)).toEqual(["em"]);
    // A notice of devd's own code to the owner is stored at em too, so only the answers count.
    expect(
      w.store
        .pendingMessages(["em"])
        .filter((m) => m.reply_to === id)
        .map((m) => m.id),
    ).toEqual(answers.map((m) => m.id));
    // A tick delivers it: the asking session's pane gets the pointer to its inbox.
    expect(await main(["tick"], w.deps)).toBe(0);
    expect(w.runner.typed.join("\n")).toContain("devd: new message");
    w.owner.stop();
  });

  test("a due reminder is sent as a reply to the original push, and a reply to it links to the ask", async () => {
    const w = world();
    await w.poll();
    const id = ask(w);
    await w.poll();
    const original = w.owner.deliveryOf("BLOCKED: A-1 needs a key");
    w.clock.advance(30 * MIN);
    await w.poll();
    const reminder = w.owner.sent.find((s) => s.text.startsWith("still blocked"));
    expect(reminder?.replyTo).toBe(original);
    if (reminder === undefined) throw new Error("no reminder");
    w.owner.post("key 9", reminder.id);
    await w.poll();
    const answers = w.store.messagesOf(["owner"]).filter((m) => m.reply_to === id);
    expect(answers.map((m) => m.text)).toEqual(["key 9"]);
    w.owner.stop();
  });

  test("a new epoch resends only the pending asks", async () => {
    const w = world();
    await w.poll();
    const first = ask(w, "BLOCKED: first");
    await w.poll();
    w.store.answerMessage(first, "owner", "done");
    ask(w, "BLOCKED: second");
    await w.poll();
    const before = w.owner.sent.length;
    w.owner.reconnect();
    await w.poll();
    await w.poll();
    const later = w.owner.sent.slice(before).map((s) => s.text);
    expect(later).toEqual(["BLOCKED: second"]);
    w.owner.stop();
  });

  test("a redelivered reply is stored once", async () => {
    const w = world();
    await w.poll();
    const id = ask(w);
    await w.poll();
    const delivery = w.owner.deliveryOf("BLOCKED: A-1 needs a key");
    if (delivery === undefined) throw new Error("the ask was not sent");
    w.owner.post("once", delivery);
    await w.poll();
    w.owner.reconnect();
    await w.poll();
    await w.poll();
    const answers = w.store.messagesOf(["owner"]).filter((m) => m.reply_to === id);
    expect(answers.map((m) => m.text)).toEqual(["once"]);
    w.owner.stop();
  });
});
