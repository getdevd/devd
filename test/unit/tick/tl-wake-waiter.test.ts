import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { typeIntoRow } from "../../../src/cli/pane-typing.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { boxOf, EMPTY, SPINNER } from "../../helpers/pane-fixtures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const SEC = 1000;
const MIN = 60_000;
const nothing = { exitCode: 0, stdout: "", stderr: "" };
const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};

/** One project with a scripted pane runner: the tick types through the real pane checks. */
function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd", "waits"), { recursive: true });
  const waitsDir = join(home, ".devd", "waits");
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const pane = { box: "", busy: false, fail: false };
  const typed: { target: string; text: string }[] = [];
  const runner: SessionRunner = {
    start: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    idle: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
    resume: unexpected,
    stop: unexpected,
    status: async () => ok("running"),
    activity: async () => ok({ quiet_s: 0, tool_running: false }),
    pane: async () => ok(pane.busy ? SPINNER : pane.box === "" ? EMPTY : boxOf(pane.box)),
    sendKeys: async (ref, key) => {
      if (pane.fail) return err({ kind: "pane-failed", detail: "fake failure" });
      if (typeof key === "object") {
        pane.box = key.text;
        typed.push({ target: ref.sessionId, text: key.text });
      } else if (key === "Enter") pane.box = "";
      return ok(undefined);
    },
  };
  const deps = depsFor(
    { home, clock, env: {} },
    () => {},
    () => {},
  );
  const configPath = join(home, "config.json");
  writeFileSync(configPath, JSON.stringify({ projects: { p: { repo: "/r/o/p" } } }));
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life: {
      store,
      runner,
      runnerFor: () => runner,
      machines: { hq: { slots: 4 } },
      clock,
      lockDir: join(home, "locks"),
      rolesDir: join(home, "roles"),
      ensure: async () => ({ ok: true, value: undefined }),
      waitsDir,
      typeInto: async (row, text, onSubmitted) => {
        const res = await typeIntoRow(deps, store, runner, row, [], [], text, onSubmitted);
        if (res === null) return null;
        return "refused" in res ? res.refused : `${res.failed.step}: ${res.failed.detail}`;
      },
    },
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({ ...nothing, stdout: JSON.stringify({ rows: [] }) }),
      raiseCap: async () => nothing,
      spawn: async () => nothing,
      worker: { live: unexpected, stopUnit: unexpected },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => nothing,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const row = (id: string, name: string, role: "tl" | "em" | "engineer", idleS: number | null) => {
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project: role === "em" ? null : "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    if (idleS !== null) store.setIdleSince(id, NOW - idleS * SEC);
  };
  const send = (to: string, from = "owner") =>
    store.addMessage({ kind: "session-tell", type: "message", from, to, text: "hi" });
  const pass = async () => {
    await tickProject("p", ctx, produceRules);
  };
  const lockFile = (session: string) => {
    writeFileSync(join(waitsDir, `${session}.lock`), JSON.stringify({ pid: process.pid }));
  };
  return { store, clock, typed, pane, row, send, pass, lockFile };
}

type World = ReturnType<typeof world>;
const parents: { role: "tl" | "em"; name: string }[] = [
  { role: "tl", name: "tl:p" },
  { role: "em", name: "em" },
];

describe("parent mail wake in the tick pass", () => {
  test("an idle TL with unacked mail and no wait gets one push; so does an EM", async () => {
    const w = world();
    w.row("tl1", "tl:p", "tl", 120);
    w.send("tl:p");
    await w.pass();
    expect(w.typed.map((t) => t.target)).toEqual(["tl1"]);
    expect(w.typed[0]?.text).toContain("run devd inbox");
    const e = world();
    e.row("em1", "em", "em", 120);
    e.send("em", "tl:p");
    await e.pass();
    expect(e.typed.map((t) => t.target)).toEqual(["em1"]);
  });

  test.each(parents)(
    "$role wakes use the same live messages as the inbox",
    async ({ role, name }) => {
      const w = world();
      w.row("parent", name, role, 120);
      const expired = w.send(name, "devd");
      w.clock.advance(25 * 60 * MIN);
      expect(w.store.pendingMessages([name, "parent"])).toEqual([]);
      await w.pass();
      expect(w.typed).toEqual([]);
      // Keep historical evidence; expiry is not an acknowledgement or deletion.
      expect(w.store.getMessage(expired)?.acked_at).toBeNull();
      const fresh = w.send(name, "devd");
      await w.pass();
      expect(w.typed).toHaveLength(1);
      expect(w.typed[0]?.text).toContain(`message ${fresh} `);
    },
  );

  test.each(parents)(
    "unanswered asks and replies still wake $role after the tell expiry",
    async ({ role, name }) => {
      for (const kind of ["ask", "reply"]) {
        const w = world();
        w.row("parent", name, role, 120);
        let id: number;
        if (kind === "ask") {
          id = w.store.addMessage({
            kind: "session-ask",
            type: "ask",
            from: "eng:A-1",
            to: name,
            text: "decision",
          });
        } else {
          const ask = w.store.addMessage({
            kind: "session-ask",
            type: "ask",
            from: name,
            to: "owner",
            text: "decision",
          });
          const answer = w.store.answerMessage(ask, "owner", "approved");
          if (!answer.ok) throw new Error(answer.error.kind);
          id = answer.value;
        }
        w.clock.advance(25 * 60 * MIN);
        expect(w.store.pendingMessages([name, "parent"]).map((m) => m.id)).toContain(id);
        await w.pass();
        expect(w.typed).toHaveLength(1);
        expect(w.typed[0]?.text).toContain(`message ${id} `);
      }
    },
  );

  test("no push when a condition is missing", async () => {
    const quiet = async (setup: (w: World) => void, mail = true) => {
      const w = world();
      w.row("tl1", "tl:p", "tl", 120);
      if (mail) w.send("tl:p");
      setup(w);
      await w.pass();
      expect(w.typed).toEqual([]);
    };
    const ackAll = (w: World) => {
      for (const m of w.store.unackedMessages()) w.store.ackMessages([m.id], ["tl:p", "tl1"]);
    };
    await quiet((w) => w.store.setIdleSince("tl1", null));
    await quiet((w) => w.store.setIdleSince("tl1", NOW - 59 * SEC));
    await quiet((w) => w.store.recordSessionExit("tl1", "stop"));
    await quiet((w) => w.store.markStopping("tl1", () => true));
    await quiet((w) => w.lockFile("tl1"));
    await quiet(() => {}, false);
    await quiet(ackAll);
    await quiet((w) => {
      ackAll(w);
      w.send("tl:other");
      w.send("eng:A-1");
      w.send("em");
    });
    // Events and flags are not messages: with no unacked ask or message nothing is typed.
    await quiet((w) => {
      w.store.appendEvent("message.pointer-pushed", { message: 1 });
      w.store.appendEvent("tick.flag", { card: "A-1" });
    }, false);
    // A draft in the prompt box and a busy pane are refused by the pane checks.
    await quiet((w) => {
      w.pane.box = "half-typed reply";
    });
    await quiet((w) => {
      w.pane.busy = true;
    });
  });

  test("a second pass sends no repeat; a failed send is retried; the mail stays unacked", async () => {
    const w = world();
    w.row("tl1", "tl:p", "tl", 120);
    const id = w.send("tl:p");
    await w.pass();
    w.clock.advance(6 * MIN);
    w.pane.box = "";
    await w.pass();
    expect(w.typed).toHaveLength(1);
    expect(w.store.unackedMessages().map((m) => m.id)).toEqual([id]);
    const f = world();
    f.row("tl1", "tl:p", "tl", 120);
    f.send("tl:p");
    f.pane.fail = true;
    await f.pass();
    f.pane.fail = false;
    f.clock.advance(MIN);
    await f.pass();
    expect(f.typed).toHaveLength(1);
    expect(f.store.unackedMessages()).toHaveLength(1);
  });

  test("no push while a pointer typed by the poll backstop is fresh, and after it", async () => {
    const w = world();
    w.row("tl1", "tl:p", "tl", 120);
    const id = w.send("tl:p");
    w.store.appendEvent("message.pointer-pushed", { message: id });
    await w.pass();
    expect(w.typed).toEqual([]);
    // Once that pointer is older than the backstop interval, the wake may type its own.
    w.clock.advance(301 * SEC);
    await w.pass();
    expect(w.typed).toHaveLength(1);
  });

  test("an Engineer row gets no push", async () => {
    const w = world();
    w.row("e1", "eng:A-1", "engineer", 500);
    w.send("eng:A-1");
    await w.pass();
    expect(w.typed).toEqual([]);
  });
});
