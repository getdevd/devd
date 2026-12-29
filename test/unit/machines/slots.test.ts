import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { err } from "../../../src/core/result.ts";
import type { SlotError } from "../../../src/sessions/slots.ts";
import { FakeSlotPorts } from "../../helpers/fake-slot-ports.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DEAD = 999_999_991;
const LIVE = 999_999_992;

/** Loads the ledger inside the test, so a base without it fails by assertion. */
async function loadLedger() {
  const mod = await import("../../../src/sessions/slots.ts").catch(() => null);
  expect(mod?.createSlotLedger).toBeDefined();
  if (mod === null) throw new Error("the slot ledger module is missing");
  return mod.createSlotLedger;
}

async function setup(extra: Record<string, string> = {}, cap: string | null = "1") {
  const createSlotLedger = await loadLedger();
  const dir = tempDir("devd-slots-");
  const ports = new FakeSlotPorts();
  const env: Record<string, string> = {
    DEVD_BOX_DIR: dir,
    HOME: join(dir, "home"),
    ...(cap === null ? {} : { DEVD_BOX_MAX_CHILDREN: cap }),
    ...extra,
  };
  const ledger = (beforePublish?: () => Promise<void>) =>
    createSlotLedger({ env, ports, beforePublish });
  const files = () => {
    const slots = join(dir, "slots");
    return existsSync(slots) ? readdirSync(slots).sort() : [];
  };
  const plant = (file: string, name: string, pid: number) => {
    mkdirSync(join(dir, "slots"), { recursive: true });
    writeFileSync(join(dir, "slots", file), `${name}\n${pid}\n`);
  };
  return { dir, ports, env, ledger, files, plant };
}

describe("the slot ledger take", () => {
  test("a take writes a two-line file, a full box refuses, and a release makes room", async () => {
    const s = await setup();
    const ledger = s.ledger();
    const first = await ledger.take("eng:A-1", 4242);
    if (!first.ok) throw new Error(first.error.detail);
    expect(readFileSync(first.value.file, "utf8")).toBe("eng:A-1\n4242\n");
    expect(first.value.file).toBe(join(s.dir, "slots", `eng:A-1.${process.pid}`));
    s.ports.alive.add(4242);

    const before = s.files();
    const second = await ledger.take("eng:A-2", 4243);
    expect(second).toEqual({
      ok: false,
      error: { kind: "full", detail: "box full: 1/1: eng:A-1" },
    });
    expect(s.files()).toEqual(before);

    first.value.release();
    expect(s.files()).toEqual([]);
    const third = await ledger.take("eng:A-2", 4243);
    expect(third.ok).toBe(true);
  });

  test("a live slot of the same name counts, so a name cannot replace another child's slot", async () => {
    const s = await setup();
    const ledger = s.ledger();
    s.ports.alive.add(LIVE);
    expect((await ledger.take("eng:A-1", LIVE)).ok).toBe(true);
    expect(await ledger.take("eng:A-1", LIVE, { sessionId: "other-attempt" })).toEqual({
      ok: false,
      error: { kind: "full", detail: "box full: 1/1: eng:A-1" },
    });
    expect(s.files()).toHaveLength(1);
  });

  test("a repeated take replaces the slot whose pid is the tmux server of the same session", async () => {
    const s = await setup();
    const ledger = s.ledger();
    s.ports.alive.add(LIVE);
    s.ports.servers.set("attempt-1", LIVE);
    expect((await ledger.take("eng:A-1", LIVE)).ok).toBe(true);
    const again = await ledger.take("eng:A-1", process.pid, { sessionId: "attempt-1" });
    expect(again.ok).toBe(true);
    expect(s.files()).toHaveLength(1);
  });

  test("setPid rewrites line 2 and keeps line 1", async () => {
    const s = await setup();
    const taken = await s.ledger().take("eng:A-1", 111);
    if (!taken.ok) throw new Error(taken.error.detail);
    const set = await taken.value.setPid(222);
    expect(set.ok).toBe(true);
    expect(readFileSync(taken.value.file, "utf8")).toBe("eng:A-1\n222\n");
    expect(s.files()).toEqual([`eng:A-1.${process.pid}`]);
  });

  test("releaseNamed removes the slots of one session only", async () => {
    const s = await setup({}, "5");
    s.ports.alive.add(LIVE);
    s.plant("old.1", "q-1", LIVE);
    const ledger = s.ledger();
    await ledger.take("eng:A-1", LIVE);
    ledger.releaseNamed("eng:A-1");
    expect(s.files()).toEqual(["old.1"]);
  });
});

describe("the stale rule", () => {
  test("a slot with no tmux session and a dead pid is removed and not counted", async () => {
    const s = await setup();
    s.plant("gone.1", "gone", DEAD);
    const taken = await s.ledger().take("eng:A-1", LIVE);
    expect(taken.ok).toBe(true);
    expect(s.files()).toEqual([`eng:A-1.${process.pid}`]);
  });

  test("a slot with a live pid and no tmux session is kept and counted", async () => {
    const s = await setup();
    s.plant("starting.1", "starting", LIVE);
    s.ports.alive.add(LIVE);
    const taken = await s.ledger().take("eng:A-1", LIVE);
    expect(taken).toEqual({
      ok: false,
      error: { kind: "full", detail: "box full: 1/1: starting" },
    });
    expect(s.files()).toEqual(["starting.1"]);
  });

  test("a slot whose default-socket tmux session exists and whose pid is dead is kept and counted", async () => {
    const s = await setup();
    s.plant("old.1", "q-session", DEAD);
    s.ports.tmux.add("q-session");
    const taken = await s.ledger().take("eng:A-1", LIVE);
    expect(taken).toEqual({
      ok: false,
      error: { kind: "full", detail: "box full: 1/1: q-session" },
    });
    expect(s.files()).toEqual(["old.1"]);
  });
});

describe("the cap rules", () => {
  const refused = (value: string) =>
    err<SlotError>({ kind: "bad-cap", detail: `bad box cap: ${value}` });

  test("DEVD_BOX_MAX_CHILDREN wins over the json file", async () => {
    const dir = tempDir("devd-slots-json-");
    const json = join(dir, "box.json");
    writeFileSync(json, JSON.stringify({ max_children: 1 }));
    const s = await setup({ DEVD_BOX_JSON: json }, "2");
    s.ports.alive.add(LIVE);
    const ledger = s.ledger();
    expect((await ledger.take("a", LIVE)).ok).toBe(true);
    expect((await ledger.take("b", LIVE)).ok).toBe(true);
    expect(await ledger.take("c", LIVE)).toMatchObject({
      error: { detail: "box full: 2/2: a,b" },
    });
  });

  test("max_children from the json file is used", async () => {
    const dir = tempDir("devd-slots-json-");
    const json = join(dir, "box.json");
    writeFileSync(json, JSON.stringify({ max_children: 1 }));
    const s = await setup({ DEVD_BOX_JSON: json }, null);
    s.ports.alive.add(LIVE);
    const ledger = s.ledger();
    expect((await ledger.take("a", LIVE)).ok).toBe(true);
    expect(await ledger.take("b", LIVE)).toMatchObject({ error: { detail: "box full: 1/1: a" } });
  });

  test("no json file gives a cap of 2", async () => {
    const s = await setup({ DEVD_BOX_JSON: join(tempDir(), "none.json") }, null);
    s.ports.alive.add(LIVE);
    const ledger = s.ledger();
    expect((await ledger.take("a", LIVE)).ok).toBe(true);
    expect((await ledger.take("b", LIVE)).ok).toBe(true);
    expect(await ledger.take("c", LIVE)).toMatchObject({ error: { detail: "box full: 2/2: a,b" } });
  });

  test.each(["0", "abc"])("DEVD_BOX_MAX_CHILDREN=%s is a bad cap and takes no slot", async (v) => {
    const s = await setup({}, v);
    expect(await s.ledger().take("a", LIVE)).toEqual(refused(v));
    expect(s.files()).toEqual([]);
  });

  test("an unreadable json file is a bad cap and takes no slot", async () => {
    const dir = tempDir("devd-slots-json-");
    const json = join(dir, "box.json");
    writeFileSync(json, "{not json");
    const s = await setup({ DEVD_BOX_JSON: json }, null);
    expect(await s.ledger().take("a", LIVE)).toEqual(refused(`unreadable ${json}`));
    expect(s.files()).toEqual([]);
  });
});

describe("concurrent admission", () => {
  test("a slot published with the starter's own pid still counts before the tmux pid is written", async () => {
    const s = await setup();
    s.ports.alive.add(LIVE);
    const taken = await s.ledger().take("eng:A-1", LIVE);
    expect(taken.ok).toBe(true);
    // No setPid yet: line 2 is the pid of the process that is starting the session.
    expect(await s.ledger().take("eng:A-2", LIVE)).toEqual({
      ok: false,
      error: { kind: "full", detail: "box full: 1/1: eng:A-1" },
    });
  });
});
