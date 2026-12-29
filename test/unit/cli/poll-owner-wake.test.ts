import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { listenCommand } from "../../../src/cli/poll.ts";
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
const EM = "00000000-0000-4000-8000-000000000001";

/**
 * A clock whose timers fire at once, so a listener backoff never parks the test. The 10 s and
 * 35 s deadlines of the HTTP transport do not fire: they only cancel a call that took too long.
 */
class QuickClock extends FakeClock {
  override timer(ms: number, fn: () => void): () => void {
    if (ms === 10_000 || ms === 35_000) return () => {};
    queueMicrotask(fn);
    return () => {};
  }
}

/** One owner text: its position in the reply stream, its text and the delivery id it answers. */
type Text = { id: number; body: string; replyTo: number | null };
const text = (id: number, body: string, replyTo: number | null = null): Text => ({
  id,
  body,
  replyTo,
});
const post = (owner: FakeOwnerHttp, ...batch: Text[]) => {
  for (const t of batch) owner.post(t.body, t.replyTo, { messageId: 500 + t.id });
};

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

function world(em: "gone" | "idle") {
  const home = tempDir();
  mkdirSync(join(home, ".devd", "locks"), { recursive: true });
  const owner = new FakeOwnerHttp();
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", owner_push: { transport_url: owner.url } }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(NOW));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.insertSession({
    session_id: EM,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: EM,
    cwd: home,
    status: "running",
    started_at: NOW - 1000,
  });
  if (em === "gone") store.recordSessionExit(EM, null);
  else store.setIdleSince(EM, NOW);
  store.close();
  const runner = new EmRunner();
  if (em === "idle") runner.status_.set(EM, "running");
  let err = "";
  const clock = new QuickClock(NOW);
  const never = (what: string) => () => {
    throw new Error(`${what} must not run`);
  };
  const deps = (extra: Partial<CliDeps>): CliDeps => ({
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: never("code host"),
    readStdin: async () => "",
    ownerFetch: owner.fetch,
    ...extra,
  });
  const read = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(NOW));
    if (!s.ok) throw new Error("store");
    try {
      return {
        texts: s.value.messagesOf(["owner"]).filter((m) => m.from_addr === "owner"),
        session: s.value.getSession(EM),
      };
    } finally {
      s.value.close();
    }
  };
  return { home, runner, deps, owner, err: () => err, read };
}
/**
 * Runs `devd poll --listen` over a first batch. The second read follows the wake of the whole
 * batch: it signals and waits at a gate. `finish` stops the listener, opens the gate and
 * awaits the exit code, so no test leaves a listener, a database handle or the lock behind.
 */
function listening(w: ReturnType<typeof world>, batch: Text[], extra: Partial<CliDeps> = {}) {
  let reads = 0;
  post(w.owner, ...batch);
  let stop = false;
  let seen: () => void = () => {};
  const done = new Promise<void>((r) => {
    seen = r;
  });
  let open: () => void = () => {};
  const gate = new Promise<void>((r) => {
    open = r;
  });
  w.owner.onReceive = async () => {
    reads++;
    if (reads === 1) return;
    seen();
    await gate;
  };
  const run = listenCommand(w.deps({ ...extra }), () => stop);
  // A real deadline that the clock double does not drive; its timer does not hold the process open.
  const limit = AbortSignal.timeout(3000);
  const deadline = new Promise<never>((_, reject) => {
    limit.addEventListener("abort", () =>
      reject(new Error("the listener did not reach its second read")),
    );
  });
  const exited = run.then((code) => {
    throw new Error(`the listener exited with ${code} before its second read`);
  });
  // The handshake settles when the second read starts, or rejects when the listener exits first or the deadline passes.
  const ready = Promise.race([done, exited, deadline]);
  return {
    done: ready,
    finish: async () => {
      stop = true;
      open();
      return run;
    },
  };
}

describe("an owner text through the real poll entry points", () => {
  test("--listen stores an owner text without resuming a gone EM", async () => {
    const w = world("gone");
    const l = listening(w, [text(1, "wake up")]);
    try {
      await l.done;
      expect(w.read().texts).toHaveLength(1);
      expect(w.runner.resumes).toEqual([]);
      expect(w.read().texts[0]?.acked_at).toBeNull();
    } finally {
      expect(await l.finish()).toBe(0);
    }
  });

  test("--listen leaves an idle EM text pending for tick", async () => {
    const w = world("idle");
    const l = listening(w, [text(1, "wake up")]);
    try {
      await l.done;
      expect(w.read().texts).toHaveLength(1);
      expect(w.read().texts[0]?.acked_at).toBeNull();
      expect(w.runner.typed).toEqual([]);
    } finally {
      expect(await l.finish()).toBe(0);
    }
  });

  test("an ordinary poll stores a reply before its tick pass", async () => {
    const w = world("gone");
    post(w.owner, text(1, "wake up"));
    const code = await main(
      ["poll"],
      // Plain poll deadlines use elapsed time; immediate timers are only for listener backoff.
      w.deps({ clock: new FakeClock(NOW) }),
    );
    expect(code).toBeGreaterThanOrEqual(0);
    expect(w.read().texts).toHaveLength(1);
    // The tick pass resumes the gone EM with the text and acks it.
    expect(w.read().texts[0]?.acked_at).not.toBeNull();
  });

  test("listener stores multiple texts without invoking recovery", async () => {
    const w = world("idle");
    let recoveries = 0;
    const l = listening(w, [text(1, "a"), text(2, "b"), text(3, "c")], {
      recoverFor: async () => {
        recoveries++;
        return [];
      },
    });
    try {
      await l.done;
      expect(w.read().texts).toHaveLength(3);
      expect(w.read().texts.every((m) => m.acked_at === null)).toBe(true);
      expect(recoveries).toBe(0);
      expect(w.runner.typed).toEqual([]);
    } finally {
      expect(await l.finish()).toBe(0);
    }
  });

  test("listener stores an answer and a later tick delivers its pointer", async () => {
    const w = world("idle");
    const opened = Store.open(join(w.home, ".devd", "devd.db"), new FakeClock(NOW));
    if (!opened.ok) throw new Error("store");
    const ask = opened.value.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "Proceed?",
    });
    opened.value.appendEvent("owner.push", { message: ask, telegram: 900 });
    opened.value.close();
    let recoveries = 0;
    const l = listening(w, [text(1, "Yes", 900)], {
      recoverFor: async () => {
        recoveries++;
        return [];
      },
    });
    try {
      await l.done;
      expect(w.read().texts.map((m) => [m.reply_to, m.text, m.acked_at])).toEqual([
        [ask, "Yes", null],
      ]);
      expect(recoveries).toBe(0);
      expect(w.runner.typed).toEqual([]);
    } finally {
      expect(await l.finish()).toBe(0);
    }
    expect(await main(["tick"], w.deps({ clock: new FakeClock(NOW) }))).toBe(0);
    expect(w.runner.typed.join("\n")).toContain("devd: new message");
    expect(w.read().texts.map((m) => [m.reply_to, m.text, m.acked_at])).toEqual([
      [ask, "Yes", null],
    ]);
  });
});
