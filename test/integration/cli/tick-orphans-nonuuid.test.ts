/**
 * The orphan check against the real worker verbs. `devd tick` and each `devd worker` call run
 * as processes of their own; the worker home holds the units, so a stop in one call shows in
 * the next. The calls and events each run observed are printed, for the run's output file.
 */
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { pinnedHq } from "../../helpers/disk-guard.ts";
import { childEnv, recordChild } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const UUID = "00000000-0000-4000-8000-0000000000a1";
// Right shape, wrong version and variant bits: the worker's z.uuid() refuses it.
const SHAPED = "00000000-0000-0000-0000-0000000000a2";
const NON = "proof-solver-12";
const TICK_MS = 60_000;
/** The file, when named, that also gets the observed calls, errors and clears (the output file of the real run). */
const EVIDENCE = process.env.DEVD_REAL_RUN_OUTPUT;

const Call = z.object({ verb: z.string(), stdin: z.string(), code: z.number(), out: z.string() });

/** Runs a script of this folder as a process. */
async function child(script: string, args: string[], env: Record<string, string>) {
  const res = await run(
    {
      cmd: process.execPath,
      args: [join(REPO_ROOT, "test/integration/cli", script), ...args],
      purpose: "test: orphan check process",
      timeoutMs: TICK_MS,
      env,
    },
    { clock: realClock, logger: new MemoryLogger(realClock), onSpawn: recordChild },
  );
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

/** A home for HQ and a home for the worker, each with its own store. `listed` runs on the worker. */
function world(listed: string[], seed: string[]) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: {
        hq: pinnedHq(4),
        w1: { slots: 4, ssh: { host: "w1", user: "dev", key: "/k" }, repos: {} },
      },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: {},
    }),
  );
  const wdir = tempDir();
  mkdirSync(join(wdir, ".devd"));
  writeFileSync(
    join(wdir, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5" }),
  );
  writeFileSync(join(wdir, "units.json"), JSON.stringify(listed));
  writeFileSync(join(wdir, "calls.jsonl"), "");
  const open = (dir: string) => {
    const s = Store.open(join(dir, ".devd", "devd.db"), new FakeClock(NOW));
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const hq = open(home);
  hq.setMachinePower({ machine: "w1", state: "running", changed_at: NOW, idle_polls: 0 });
  for (const session of seed)
    hq.appendEvent("tick.orphan-seen", { machine: "w1", session, reason: "no-row" });
  hq.close();
  // The worker's own store holds a row for each id it lists, whatever its form.
  const worker = open(wdir);
  for (const id of listed)
    worker.insertSession({
      session_id: id,
      name: `eng:${id}`,
      role: "engineer",
      card_id: "A-1",
      project: "p0",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: wdir,
      status: "running",
      started_at: 1_000,
    });
  worker.close();

  /** One real `devd tick`, with the clock `min` minutes after the seeded spells. */
  const tick = async (min: number) => {
    const out = await child(
      "tick-orphans-nonuuid-tick.worker.ts",
      [home, wdir, String(NOW + min * MIN)],
      childEnv(home),
    );
    expect(out.exitCode).toBe(0);
  };
  const calls = () =>
    readFileSync(join(wdir, "calls.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => Call.parse(JSON.parse(l)));
  const events = (kind: string) => {
    const s = open(home);
    try {
      return s.eventsOfKind(kind);
    } finally {
      s.close();
    }
  };
  const count = (kind: string, session: string) =>
    events(kind).filter((e) => e.data.session === session).length;
  const stopCalls = () =>
    calls()
      .filter((c) => c.verb === "stop-unit")
      .map((c) => z.object({ session_id: z.string() }).parse(JSON.parse(c.stdin)).session_id);
  const emit = (line: string) => {
    console.log(line);
    if (EVIDENCE !== undefined) appendFileSync(EVIDENCE, `${line}\n`);
  };
  const report = (name: string) =>
    emit(
      `${JSON.stringify({
        test: name,
        calls: calls(),
        errors: events("tick.error").length,
        clears: events("tick.orphan-clear").map((e) => e.data.session),
        checks: events("tick.orphan-check").map((e) => e.data),
      })}`,
    );
  return { tick, calls, events, count, stopCalls, report };
}

if (EVIDENCE !== undefined) writeFileSync(EVIDENCE, "");

describe("orphan check with an id that is not a session id", () => {
  test("stops the real orphan once and skips the other id", async () => {
    const w = world([NON, UUID], [NON, UUID]);
    await w.tick(31);
    w.report("stops the real orphan once");
    expect(w.stopCalls()).toEqual([UUID]);
    expect(w.events("tick.error")).toEqual([]);
    expect(w.count("session.orphan-stopped", UUID)).toBe(1);
    expect(w.count("tick.orphan-seen", NON)).toBe(1);
    expect(w.count("tick.orphan-clear", NON)).toBe(1);
    const check = w.events("tick.orphan-check").filter((e) => e.data.machine !== "hq");
    expect(check).toHaveLength(1);
    expect(check[0]?.data.skipped).toEqual([NON]);
  });

  test("an id of the right shape that z.uuid() refuses is skipped too", async () => {
    const w = world([SHAPED, UUID], [SHAPED, UUID]);
    await w.tick(31);
    expect(w.stopCalls()).toEqual([UUID]);
    expect(w.events("tick.error")).toEqual([]);
    expect(w.events("tick.orphan-check")[0]?.data.skipped).toEqual([SHAPED]);
  });

  test("clears the old spell once, not at every check", async () => {
    const w = world([NON, UUID], [NON, UUID]);
    await w.tick(31);
    await w.tick(41);
    w.report("clears once");
    expect(w.calls().filter((c) => c.verb === "live")).toHaveLength(2);
    expect(w.count("tick.orphan-clear", NON)).toBe(1);
    expect(w.events("tick.error")).toEqual([]);
  });

  test("lists only non-session ids: no stop, no error, no new spell", async () => {
    for (const seed of [["q-acmeco-main-462", "tl-devd"], []]) {
      const w = world(["q-acmeco-main-462", "tl-devd"], seed);
      await w.tick(31);
      expect(w.stopCalls()).toEqual([]);
      expect(w.events("tick.error")).toEqual([]);
      expect(w.events("tick.orphan-seen")).toHaveLength(seed.length);
    }
  });
});
