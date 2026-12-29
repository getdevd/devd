import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

type TlOpts = {
  id: string;
  idleS: number | null;
  gone?: boolean;
  stopping?: boolean;
  startedAt?: number;
};

function world() {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"), { recursive: true });
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { devd: { repo: "/r", connection: "c" } },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 1, ssh: { host: "w1", user: "u", key: "/k" }, repos: { devd: ["/w1/devd"] } },
    },
  };
  writeFileSync(
    join(dir, ".devd", "config.json"),
    JSON.stringify({ ...config, claude_model: "m" }),
  );
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "Todo", "first");
  const { factory } = fakeFactory({ c: fake });
  const told: string[][] = [];
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: { spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    failed: false,
    tally: newTally(),
    tell: async (argv: readonly string[]) => {
      told.push([...argv]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  // Another Engineer, so the scan has a row and no TL row.
  store.insertSession({
    session_id: "eng-1",
    name: "eng:Z-1",
    role: "engineer",
    card_id: "Z-1",
    project: "devd",
    machine: "hq",
    runtime: "claude",
    handle: "e",
    cwd: "/nonexistent",
    status: "running",
    started_at: 1,
  });
  const tl = (o: TlOpts) => {
    store.insertSession({
      session_id: o.id,
      name: "tl:devd",
      role: "tl",
      card_id: null,
      project: "devd",
      machine: "hq",
      runtime: "claude",
      handle: o.id,
      cwd: "/r",
      status: o.gone === true ? "gone" : "running",
      started_at: o.startedAt ?? 1,
    });
    if (o.idleS !== null) store.setIdleSince(o.id, NOW - o.idleS * 1000);
    if (o.stopping === true) store.markStopping(o.id, () => true);
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: dir },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    reviewer: () => {
      throw new Error("never");
    },
    tracker: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  const scan = async () => {
    let out = "";
    const code = await main(["scan", "--tl", "devd", "--json"], {
      ...deps,
      out: (t) => {
        out += t;
      },
    });
    expect(code).toBe(0);
    return z.object({ rows: z.array(z.record(z.string(), z.unknown())) }).parse(JSON.parse(out))
      .rows;
  };
  const wakes = () => store.eventsOfKind("tick.act").filter((e) => e.data.action === "tlwake");
  return { ctx, tl, scan, told, wakes, store };
}

/** Runs the real scan, then one wake pass over its rows; returns the wake count. */
async function run(w: ReturnType<typeof world>): Promise<number> {
  const mod = await import("../../../src/tick/tl-wake.ts").catch(() => null);
  expect(mod?.wakeIdleTl).toBeDefined();
  const rows = await w.scan();
  expect(rows.map((r) => r.card_id)).toEqual(["Z-1"]);
  expect(rows.some((r) => String(r.address).startsWith("tl:"))).toBe(false);
  await mod?.wakeIdleTl(w.ctx, "devd", rows);
  expect(w.wakes()).toHaveLength(w.told.length);
  return w.told.length;
}

describe("wakeIdleTl reads the TL from the store", () => {
  test("an idle TL with no scan row gets one wake", async () => {
    const w = world();
    w.tl({ id: "t1", idleS: 120 });
    expect(await run(w)).toBe(1);
    expect(w.told[0]?.slice(0, 2)).toEqual(["tell", "tl:devd"]);
    expect(w.wakes()).toHaveLength(1);
  });

  test("the idle time must be at least 60 s", async () => {
    const working = world();
    working.tl({ id: "t1", idleS: null });
    expect(await run(working)).toBe(0);
    const short = world();
    short.tl({ id: "t1", idleS: 59 });
    expect(await run(short)).toBe(0);
    const exact = world();
    exact.tl({ id: "t1", idleS: 60 });
    expect(await run(exact)).toBe(1);
  });

  test("a stopping, gone or missing TL gets no wake", async () => {
    const stopping = world();
    stopping.tl({ id: "t1", idleS: 120, stopping: true });
    expect(await run(stopping)).toBe(0);
    const gone = world();
    gone.tl({ id: "t1", idleS: 120, gone: true });
    expect(await run(gone)).toBe(0);
    expect(await run(world())).toBe(0);
  });

  // The store allows one live row per name, so the older row of a pair is always gone.
  test("the newest of two TL rows decides, in both creation orders", async () => {
    const idleNewer = world();
    idleNewer.tl({ id: "t1", idleS: null, gone: true, startedAt: 1 });
    idleNewer.tl({ id: "t2", idleS: 120, startedAt: 2 });
    expect(await run(idleNewer)).toBe(1);
    const idleOlder = world();
    idleOlder.tl({ id: "t1", idleS: 120, gone: true, startedAt: 1 });
    idleOlder.tl({ id: "t2", idleS: null, startedAt: 2 });
    expect(await run(idleOlder)).toBe(0);
  });

  test("the newest row is chosen by start time, not by insert order", async () => {
    const idleNewest = world();
    idleNewest.tl({ id: "t1", idleS: 120, startedAt: 10 });
    idleNewest.tl({ id: "t2", idleS: null, gone: true, startedAt: 5 });
    expect(await run(idleNewest)).toBe(1);
    const goneNewest = world();
    goneNewest.tl({ id: "t1", idleS: null, startedAt: 5 });
    goneNewest.tl({ id: "t2", idleS: 120, gone: true, startedAt: 10 });
    expect(await run(goneNewest)).toBe(0);
  });
});
