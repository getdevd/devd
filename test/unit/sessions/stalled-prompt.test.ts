import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Keys = { readonly text: string } | "Enter" | "Escape" | "Down" | "Up";
type Lib = typeof import("../../../src/sessions/stalled-prompt.ts");

const PROMPT = "Do you want to proceed?";
const bad = (kind: "pane-failed" | "idle-failed" | "keys-failed"): SessionError => ({
  kind,
  detail: "boom",
});

/** A runner with a pane, an idle value and a key log per session, each able to fail. */
class Fake extends StubRunner {
  readonly panes = new Map<string, string>();
  readonly idles = new Map<string, number>();
  readonly keys: { id: string; keys: Keys }[] = [];
  /** Results for the next pane reads, oldest first; once empty the pane text is read. */
  paneQueue: Result<string, SessionError>[] = [];
  idleFails = false;
  /** Keys that fail, as "Escape", "text" or "Enter", and what an accepted key does to the pane. */
  failKeys = new Set<string>();
  onKeys: (id: string, keys: Keys) => void = () => {};

  override async idle(s?: SessionRef) {
    if (this.idleFails) return err<SessionError>(bad("idle-failed"));
    return ok(this.idles.get(s?.sessionId ?? "") ?? 0);
  }
  override async pane(s?: SessionRef) {
    const queued = this.paneQueue.shift();
    if (queued !== undefined) return queued;
    return ok(this.panes.get(s?.sessionId ?? "") ?? "");
  }
  override async sendKeys(s?: SessionRef, k: Keys = "Enter") {
    const kind = typeof k === "string" ? k : "text";
    if (this.failKeys.has(kind)) return err<SessionError>(bad("keys-failed"));
    this.keys.push({ id: s?.sessionId ?? "", keys: k });
    this.onKeys(s?.sessionId ?? "", k);
    return ok(undefined);
  }
}

async function lib(): Promise<Lib> {
  const mod = await import("../../../src/sessions/stalled-prompt.ts").catch(() => null);
  expect(mod?.nudgeStalledPrompts).toBeDefined();
  if (mod === null) throw new Error("src/sessions/stalled-prompt.ts is missing");
  return mod;
}

function world() {
  const dir = tempDir();
  const dbPath = join(dir, "devd.db");
  const clock = new FakeClock(1_000);
  const open = () => {
    const o = Store.open(dbPath, clock);
    if (!o.ok) throw new Error(o.error.kind);
    return o.value;
  };
  const first = open();
  const rows: [string, string, "tl" | "em" | "engineer", string | null][] = [
    ["tl-id", "tl:p", "tl", "p"],
    ["em-id", "em", "em", null],
    ["eng-id", "eng:A-1", "engineer", "p"],
  ];
  for (const [id, name, role, project] of rows)
    first.insertSession({
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project,
      machine: "hq",
      runtime: "fake",
      handle: name,
      cwd: "/w",
      status: "running",
      started_at: 1_000,
    });
  first.close();
  const runner = new Fake();
  const told: { to: string; text: string }[] = [];
  const state = { tellFails: false, messagesFail: false };
  // Each pass runs on a new store object over the same database.
  const pass = async () => {
    const mod = await lib();
    const store = open();
    try {
      // A store whose message read throws, for the unreadable-message case.
      const seen = new Proxy(store, {
        get(target, key) {
          if (key === "messagesOf" && state.messagesFail)
            return () => {
              throw new Error("messages unreadable");
            };
          const v = Reflect.get(target, key, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      return await mod.nudgeStalledPrompts({
        store: seen,
        runner,
        tell: async (argv) => {
          if (state.tellFails) return { exitCode: 1, stdout: "", stderr: "no" };
          told.push({ to: argv[1] ?? "", text: argv[2] ?? "" });
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
    } finally {
      store.close();
    }
  };
  const record = (id: string) => {
    const store = open();
    try {
      return store.promptNudge(id);
    } finally {
      store.close();
    }
  };
  const seed = (id: string, rec: Parameters<Store["savePromptNudge"]>[1]) => {
    const store = open();
    store.savePromptNudge(id, rec);
    store.close();
  };
  const message = (to: string, text: string) => {
    const store = open();
    store.addMessage({ kind: "session-tell", type: "message", from: "em", to, text });
    store.close();
  };
  const stall = (id: string, text = PROMPT, idle = 200) => {
    runner.panes.set(id, text);
    runner.idles.set(id, idle);
  };
  const sent = (id = "tl-id") => runner.keys.filter((k) => k.id === id).map((k) => k.keys);
  return { runner, told, state, pass, record, seed, message, stall, sent };
}

describe("a TL or EM stuck on a permission prompt", () => {
  test("a TL gets Escape, a resend, one tell to the EM, then nothing", async () => {
    const w = world();
    w.message("tl-id", "run the card");
    w.stall("tl-id");
    await w.pass();
    expect(w.sent()).toEqual(["Escape"]);
    await w.pass();
    expect(w.sent()).toEqual(["Escape", { text: "run the card" }, "Enter"]);
    expect(w.told).toHaveLength(0);
    await w.pass();
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.to).toBe("em");
    const keys = w.runner.keys.length;
    await w.pass();
    expect(w.told).toHaveLength(1);
    expect(w.runner.keys).toHaveLength(keys);
  });

  test("an EM's tell goes to the owner", async () => {
    const w = world();
    w.stall("em-id");
    for (let i = 0; i < 4; i++) await w.pass();
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.to).toBe("owner");
    expect(w.sent("em-id")).toEqual(["Escape"]);
  });

  test("an Engineer is never touched", async () => {
    const w = world();
    w.stall("eng-id");
    await w.pass();
    expect(w.runner.keys).toHaveLength(0);
  });

  test("text above the last 15 lines, idle 100 s, and a prompt in history send nothing", async () => {
    const w = world();
    w.stall("tl-id", `${PROMPT}\n${"x\n".repeat(15)}`);
    await w.pass();
    w.stall("tl-id", PROMPT, 100);
    await w.pass();
    for (const mark of ["●", "⏺", ">"]) {
      w.stall("tl-id", `${PROMPT}\n${mark} did it`);
      await w.pass();
    }
    expect(w.runner.keys).toHaveLength(0);
    expect(w.record("tl-id")).toBeNull();
  });

  test.each([
    "Do you want to proceed",
    "Allow this tool",
    "permission to use",
    "was blocked",
    "request was refused",
  ])("%s gives one Escape at idle 180 s and none at 179 s", async (pattern) => {
    const w = world();
    w.stall("tl-id", `a ${pattern} b`, 179);
    await w.pass();
    expect(w.runner.keys).toHaveLength(0);
    w.stall("tl-id", `a ${pattern} b`, 180);
    await w.pass();
    expect(w.sent()).toEqual(["Escape"]);
  });

  test("a changed pane clears the record; the next stall starts at Escape", async () => {
    const w = world();
    w.stall("tl-id");
    await w.pass();
    w.stall("tl-id", `${PROMPT} (again)`);
    await w.pass();
    expect(w.record("tl-id")).toBeNull();
    await w.pass();
    expect(w.sent()).toEqual(["Escape", "Escape"]);
  });

  test("in state none, idle under 180 s and back with the same pane starts again", async () => {
    const w = world();
    w.stall("tl-id");
    w.runner.failKeys.add("Escape");
    await w.pass();
    expect(w.record("tl-id")?.state).toBe("none");
    w.stall("tl-id", PROMPT, 10);
    await w.pass();
    expect(w.record("tl-id")).toBeNull();
    w.runner.failKeys.clear();
    w.stall("tl-id");
    await w.pass();
    expect(w.sent()).toEqual(["Escape"]);
  });

  test("a pane change caused by Escape does not clear the record", async () => {
    const w = world();
    w.message("tl-id", "go");
    w.stall("tl-id");
    w.runner.onKeys = (id, k) => {
      if (k === "Escape") w.runner.panes.set(id, `${PROMPT}\n(escaped)`);
    };
    await w.pass();
    await w.pass();
    expect(w.sent()).toEqual(["Escape", { text: "go" }, "Enter"]);
  });

  test("idle 5 s after an action with the same pane still moves on", async () => {
    const w = world();
    w.message("tl-id", "go");
    w.stall("tl-id");
    await w.pass();
    w.runner.idles.set("tl-id", 5);
    await w.pass();
    expect(w.sent()).toEqual(["Escape", { text: "go" }, "Enter"]);
    await w.pass();
    expect(w.told).toHaveLength(1);
  });

  test("a failed Escape, resend and tell are each retried without repeating earlier actions", async () => {
    const w = world();
    w.message("tl-id", "go");
    w.stall("tl-id");
    w.runner.failKeys.add("Escape");
    await w.pass();
    expect(w.record("tl-id")?.state).toBe("none");
    w.runner.failKeys.clear();
    await w.pass();
    expect(w.record("tl-id")?.state).toBe("escaped");
    w.runner.failKeys.add("text");
    await w.pass();
    expect(w.record("tl-id")?.state).toBe("escaped");
    w.runner.failKeys.clear();
    await w.pass();
    expect(w.record("tl-id")?.state).toBe("resent");
    w.state.tellFails = true;
    await w.pass();
    expect(w.record("tl-id")?.told).toBe(false);
    w.state.tellFails = false;
    await w.pass();
    await w.pass();
    expect(w.sent()).toEqual(["Escape", { text: "go" }, "Enter"]);
    expect(w.told).toHaveLength(1);
  });

  test("a failed initial read changes nothing; the next good read continues", async () => {
    const w = world();
    w.message("tl-id", "go");
    w.stall("tl-id");
    w.stall("em-id");
    await w.pass();
    // The TL is escaped. Put the EM in resent with the same pane.
    const em = w.record("em-id");
    if (em === null) throw new Error("no record");
    w.seed("em-id", { ...em, state: "resent" });
    const before = [w.record("tl-id"), w.record("em-id")];
    const keys = w.runner.keys.length;
    w.runner.idleFails = true;
    await w.pass();
    w.runner.idleFails = false;
    w.runner.paneQueue = [err(bad("pane-failed")), err(bad("pane-failed"))];
    await w.pass();
    expect([w.record("tl-id"), w.record("em-id")]).toEqual(before);
    expect(w.runner.keys).toHaveLength(keys);
    expect(w.told).toHaveLength(0);
    await w.pass();
    expect(w.sent()).toEqual(["Escape", { text: "go" }, "Enter"]);
    expect(w.told).toEqual([expect.objectContaining({ to: "owner" })]);
  });

  test("a failed re-read after Escape keeps escaped; the next good read resends once", async () => {
    const w = world();
    w.message("tl-id", "go");
    w.stall("tl-id");
    w.runner.onKeys = (_id, k) => {
      if (k === "Escape") w.runner.paneQueue = [err(bad("pane-failed"))];
    };
    await w.pass();
    expect(w.record("tl-id")?.state).toBe("escaped");
    expect(w.record("tl-id")?.watermark).toBeNull();
    w.runner.onKeys = () => {};
    await w.pass();
    expect(w.sent()).toEqual(["Escape", { text: "go" }, "Enter"]);
    w.stall("tl-id", "something else entirely");
    await w.pass();
    expect(w.record("tl-id")).toBeNull();
  });

  test("a session with no last message, or an unreadable one, skips the resend", async () => {
    const w = world();
    w.stall("tl-id");
    await w.pass();
    await w.pass();
    expect(w.record("tl-id")).toMatchObject({ state: "resent", resendSkipped: true });
    expect(w.sent()).toEqual(["Escape"]);
    await w.pass();
    expect(w.told).toHaveLength(1);
  });

  test("an unreadable message history skips the resend and the record survives", async () => {
    const w = world();
    w.message("tl-id", "go");
    w.stall("tl-id");
    await w.pass();
    w.state.messagesFail = true;
    await w.pass();
    w.state.messagesFail = false;
    expect(w.record("tl-id")).toMatchObject({ state: "resent", resendSkipped: true });
    expect(w.sent()).toEqual(["Escape"]);
    await w.pass();
    expect(w.told).toHaveLength(1);
  });

  test("a failed Enter after typed text is retried alone, even when typing changed the pane", async () => {
    const w = world();
    w.message("tl-id", "go");
    w.stall("tl-id");
    await w.pass();
    w.runner.onKeys = (id, k) => {
      if (typeof k === "object") w.runner.panes.set(id, `${PROMPT}\n> go`);
    };
    w.runner.failKeys.add("Enter");
    await w.pass();
    expect(w.record("tl-id")).toMatchObject({ state: "escaped", typed: true });
    w.runner.failKeys.clear();
    await w.pass();
    expect(w.sent()).toEqual(["Escape", { text: "go" }, "Enter"]);
    expect(w.record("tl-id")).toMatchObject({ state: "resent", typed: false });
  });

  test("a pane re-read that throws keeps the state of the action that worked", async () => {
    const w = world();
    w.stall("tl-id");
    w.runner.onKeys = () => {
      w.runner.pane = async () => {
        throw new Error("tmux died");
      };
    };
    await w.pass();
    expect(w.record("tl-id")).toMatchObject({ state: "escaped", watermark: null });
  });

  test("a resend whose re-read fails keeps resent; two good passes later it tells once", async () => {
    const w = world();
    w.message("tl-id", "go");
    w.stall("tl-id");
    await w.pass();
    w.runner.onKeys = (_id, k) => {
      if (k === "Enter") w.runner.paneQueue = [err(bad("pane-failed"))];
    };
    await w.pass();
    w.runner.onKeys = () => {};
    expect(w.record("tl-id")).toMatchObject({ state: "resent", watermark: null });
    await w.pass();
    expect(w.told).toHaveLength(0);
    expect(w.record("tl-id")?.watermark).not.toBeNull();
    await w.pass();
    expect(w.told).toHaveLength(1);
  });

  test("a resend that changes the pane does not clear the record; the next pass tells", async () => {
    const w = world();
    w.message("tl-id", "go");
    w.stall("tl-id");
    await w.pass();
    w.runner.onKeys = (id, k) => {
      if (typeof k === "object") w.runner.panes.set(id, `${PROMPT}\n(resent)`);
    };
    await w.pass();
    await w.pass();
    expect(w.told).toHaveLength(1);
  });
});
