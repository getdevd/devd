/** Hooks leave messages in the inbox regardless of the former batch window. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { depsFor, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "66666666-6666-4666-8666-666666666666";
const MIN = 60_000;
const START = 1_700_000_000_000;

const HELD = "hook is waiting";

/** A clock whose `sleep` awaits `onSleep` first, then moves time. A throw ends the hook run. */
class HookClock extends FakeClock {
  sleeps = 0;
  onSleep: (n: number) => void | Promise<void> = () => {};
  constructor() {
    super(START);
  }
  override async sleep(ms: number): Promise<void> {
    await this.onSleep(++this.sleeps);
    return super.sleep(ms);
  }
}

/** What a hook run printed, and whether it was ended at its first wait. */
type Ran = { out: string; held: boolean };

type RoleCase = { role: "tl" | "em" | "engineer"; addr: string };
const ROLES: [RoleCase & { role: "tl" }, RoleCase & { role: "em" }] = [
  { role: "tl", addr: "tl:devd" },
  { role: "em", addr: "em" },
];

function world(r: RoleCase, config: object = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const file = join(home, ".devd", "config.json");
  writeFileSync(file, JSON.stringify(config));
  const clock = new HookClock();
  const db = join(home, ".devd", "devd.db");
  const store = <T>(fn: (s: Store) => T): T => {
    const opened = Store.open(db, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return fn(opened.value);
    } finally {
      opened.value.close();
    }
  };
  store((s) =>
    s.insertSession({
      session_id: SID,
      name: r.addr,
      role: r.role,
      card_id: null,
      project: r.role === "tl" ? "devd" : null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    }),
  );
  const env = {
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_SESSION_ID: SID,
    DEVD_ROLE: r.role,
    ...(r.role === "tl" ? { DEVD_PROJECT: "devd" } : {}),
  };
  const goto = (minutes: number) => clock.advance(START + minutes * MIN - clock.now());
  const tell = (from: string, type: "message" | "ask" = "message") =>
    store((s) =>
      s.addMessage({ kind: "session-tell", type, from, to: r.addr, text: `from ${from}` }),
    );
  const hook = async (
    event: "Stop" | "UserPromptSubmit",
    e: Record<string, string> = env,
    active = false,
  ): Promise<Ran> => {
    let out = "";
    const stdin = event === "Stop" ? JSON.stringify({ stop_hook_active: active }) : "{}";
    const deps = depsFor(
      { home, clock, env: e, stdin },
      (t) => (out += t),
      () => {},
    );
    try {
      await main(["hook", event], deps);
      return { out, held: false };
    } catch (x) {
      if (x instanceof Error && x.message === HELD) return { out, held: true };
      throw x;
    }
  };
  /** A Stop run that is ended at its first wait; `held` says whether it waited. */
  const stopNow = async (e: Record<string, string> = env, active = false): Promise<Ran> => {
    clock.onSleep = () => {
      throw new Error(HELD);
    };
    try {
      return await hook("Stop", e, active);
    } finally {
      clock.onSleep = () => {};
    }
  };
  // The config-change notice of devd is stored at em, so only the lines of sessions count.
  const pending = () =>
    store((s) => s.pendingMessages([SID, r.addr])).filter(
      (m) => m.message_kind !== "config-changed",
    );
  /** What the model does after a delivery: `devd ack` for each pending message. */
  const ackAll = async () => {
    const ids = pending().map((m) => String(m.id));
    const res = await run(["ack", ...ids], { home, clock, env });
    expect(res.code).toBe(0);
  };
  const blocks = () => store((s) => s.getSession(SID)?.blocks_in_row);
  const setMinutes = (key: string, value: string) =>
    run(["config", "set", `hook.batch_minutes.${key}`, value], { home, clock, env });
  return {
    home,
    file,
    clock,
    store,
    env,
    goto,
    tell,
    hook,
    stopNow,
    pending,
    ackAll,
    blocks,
    setMinutes,
  };
}

describe.each(ROLES)("$role session", (r: RoleCase) => {
  test.each([0, 3, 10])(
    "the stop hook is silent and the prompt hook lists every pending message with batch setting %i",
    async (minutes) => {
      const w = world(r, { hook: { batch_minutes: { [r.role]: minutes } } });
      w.tell("eng:A-1");
      w.tell("owner", "ask");
      for (const time of [0, 3, 10, 11]) {
        w.goto(time);
        const start = w.clock.now();
        expect(await w.stopNow()).toEqual({ out: "", held: false });
        const prompt = await w.hook("UserPromptSubmit");
        expect(prompt.held).toBe(false);
        expect(prompt.out).toContain("from eng:A-1");
        expect(prompt.out).toContain("from owner");
        expect(w.clock.now()).toBe(start);
        expect(w.clock.sleeps).toBe(0);
        expect(w.pending()).toHaveLength(2);
        expect(w.pending().every((m) => m.acked_at === null)).toBe(true);
      }
      const inbox = await run(["inbox", "--peek"], { home: w.home, clock: w.clock, env: w.env });
      expect(inbox.code).toBe(0);
      expect(inbox.out).toContain("from eng:A-1");
      expect(inbox.out).toContain("from owner");
      expect(w.pending()).toHaveLength(2);
      await w.ackAll();
      expect(w.pending()).toHaveLength(0);
      const after = await run(["inbox", "--peek"], { home: w.home, clock: w.clock, env: w.env });
      expect(after.code).toBe(0);
      expect(after.out).not.toContain("from eng:A-1");
      expect(after.out).not.toContain("from owner");
    },
  );

  test("an active Stop leaves the block count and pending message intact", async () => {
    const w = world(r);
    w.store((s) => s.setBlocksInRow(SID, 7));
    w.tell("eng:A-1");
    expect(await w.stopNow(w.env, true)).toEqual({ out: "", held: false });
    expect(w.blocks()).toBe(7);
    expect(w.pending()).toHaveLength(1);
    expect(w.pending()[0]?.acked_at).toBeNull();
  });

  test("changing the batch setting leaves messages for explicit inbox and ack", async () => {
    const w = world(r, { hook: { batch_minutes: { [r.role]: 10 } } });
    w.tell("eng:A-1");
    expect(await w.stopNow()).toEqual({ out: "", held: false });
    expect((await w.setMinutes(r.role, "0")).code).toBe(0);
    expect(await w.stopNow()).toEqual({ out: "", held: false });
    expect(w.pending()).toHaveLength(1);
    const inbox = await run(["inbox", "--peek"], { home: w.home, clock: w.clock, env: w.env });
    expect(inbox.code).toBe(0);
    expect(inbox.out).toContain("from eng:A-1");
    await w.ackAll();
    expect(w.pending()).toHaveLength(0);
  });
});

describe("engineer session", () => {
  test("Stop leaves messages pending without blocking", async () => {
    const w = world({ role: "engineer", addr: "eng:A-1" });
    w.tell("eng:A-2");
    const env = { ...w.env, DEVD_CARD: "A-1" };
    expect(await w.stopNow(env)).toEqual({ out: "", held: false });
    expect(w.pending()).toHaveLength(1);
    expect(w.pending()[0]?.acked_at).toBeNull();
  });
});

describe("human sender", () => {
  test("only the exact address owner is human", async () => {
    const mod = await import("../../../src/cli/hook-messages.ts");
    expect(mod.isHumanMessage).toBeDefined();
    const table: [string, boolean][] = [
      ["owner", true],
      ["devd", false],
      ["eng:A-1", false],
      ["tl:devd", false],
      ["", false],
      [" ", false],
      ["Owner", false],
    ];
    for (const [from, human] of table) expect(mod.isHumanMessage({ from_addr: from })).toBe(human);
  });
});

describe("the config key", () => {
  test("defaults to 10 and accepts integers of 0 or more", () => {
    const home = tempDir();
    const file = join(home, "config.json");
    const read = (c: object) => {
      writeFileSync(file, JSON.stringify(c));
      return loadConfig(file);
    };
    expect(read({}).ok).toBe(true);
    for (const v of [0, 1, 25]) expect(read({ hook: { batch_minutes: { tl: v } } }).ok).toBe(true);
    for (const v of [-1, 2.5, "5"])
      expect(read({ hook: { batch_minutes: { em: v } } }).ok).toBe(false);
  });

  test("the default is 10 for both roles", async () => {
    const mod = await import("../../../src/core/config.ts");
    expect(mod.hookBatchMinutes).toBeDefined();
    expect(mod.hookBatchMinutes({}, "tl")).toBe(10);
    expect(mod.hookBatchMinutes({}, "em")).toBe(10);
  });

  test("config set persists one role and refuses a fraction", async () => {
    const w = world(ROLES[1]);
    expect((await w.setMinutes("tl", "5")).code).toBe(0);
    const config = loadConfig(w.file);
    if (!config.ok) throw new Error("config unreadable");
    const mod = await import("../../../src/core/config.ts");
    expect(mod.hookBatchMinutes(config.value, "tl")).toBe(5);
    expect(mod.hookBatchMinutes(config.value, "em")).toBe(10);
    expect((await w.setMinutes("em", "2.5")).code).not.toBe(0);
  });
});
