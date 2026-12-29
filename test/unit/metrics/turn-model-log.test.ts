/**
 * Each turn row carries its own model, tool and CLI version, and each review row the call of the
 * reviewer that answered. Cost is priced per turn, grouped by role and model.
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { routedTransport } from "../../helpers/fake-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.UTC(2026, 10, 27, 12);
const START = NOW - 3_600_000;
const SID = "3d1f6a52-0000-4000-8000-000000000001";
const SONNET = "claude-sonnet-5-5";
const OPUS = "claude-opus-5-5";
const usage = (i: number, cr: number, cc: number, o: number) => ({
  input_tokens: i,
  cache_read_tokens: cr,
  cache_creation_tokens: cc,
  output_tokens: o,
});

function openStore(home: string) {
  mkdirSync(join(home, ".devd"), { recursive: true });
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(NOW));
  if (!opened.ok) throw new Error("store did not open");
  return opened.value;
}

const session = (id: string, over: Partial<NewSession> = {}): NewSession => ({
  session_id: id,
  name: `eng:${id}`,
  role: "engineer",
  card_id: `C-${id}`,
  project: null,
  machine: "w1",
  runtime: "remote",
  handle: id,
  cwd: "/x",
  status: "running",
  started_at: START,
  ...over,
});

async function metrics(home: string, args: string[] = []) {
  let out = "";
  const nope = () => {
    throw new Error("not used");
  };
  const deps: CliDeps = {
    clock: new FakeClock(NOW),
    env: { HOME: home },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: nope,
    reviewer: nope,
    verifyResults: nope,
    runner: nope,
    git: nope,
    codeHost: nope,
    readStdin: async () => "",
  };
  await main(["metrics", ...args], deps);
  return out;
}

test("a session with turns on two models is priced per turn and grouped by role and model", async () => {
  const home = tempDir();
  const store = openStore(home);
  store.insertSession(session("s1"), { at: START });
  store.recordSegmentMessages("s1", [
    {
      id: "m1",
      model: SONNET,
      tool: "claude",
      cli_version: "2.1.330",
      at: START + 1,
      usage: usage(1_000_000, 2_000_000, 500_000, 100_000),
    },
    {
      id: "m2",
      model: OPUS,
      tool: "claude",
      cli_version: "2.1.330",
      at: START + 2,
      usage: usage(1_000_000, 1_000_000, 1_000_000, 1_000_000),
    },
  ]);
  store.close();
  const out = await metrics(home);
  // Sonnet: 2 + 0.2 + 2 + 1 = 5.2; Opus: 4 + 0.2 + 8 + 20 = 32.2.
  expect(out).toContain(
    "cost role-model engineer/claude-sonnet-5-5: $5.2000  1 turns  input $2.0000  cache read $0.2000  cache write $2.0000  output $1.0000",
  );
  expect(out).toContain("cost role-model engineer/claude-opus-5-5: $32.2000");
  expect(out).toContain("cost role engineer: $37.4000  2 turns");
});

test("a null-launch session keeps its cost; a null model counts once as unknown and synthetic is not a turn", async () => {
  const home = tempDir();
  const store = openStore(home);
  store.insertSession(session("s2", { runtime: "remote" }), { at: START });
  store.recordSegmentMessages("s2", [
    { id: "a", model: SONNET, tool: "claude", at: START + 1, usage: usage(1_000_000, 0, 0, 0) },
    { id: "b", model: null, tool: "claude", at: START + 2, usage: usage(10, 0, 0, 0) },
    { id: "c", model: "<synthetic>", tool: "claude", at: START + 3, usage: usage(5, 0, 0, 0) },
  ]);
  store.close();
  const out = await metrics(home, ["--json"]);
  const cost = JSON.parse(out).cost;
  expect(cost.unknown_turns).toBe(1);
  expect(cost.total.turns).toBe(2);
  expect(cost.by_role_model.engineer[SONNET].cost_usd).toBeCloseTo(2);
  expect(cost.by_role_model.engineer.unknown.turns).toBe(1);
  expect(cost.unpriced_sessions).toEqual([]);
  expect(await metrics(home)).toContain("cost unknown turns: 1");
});

test("the cost estimate prices the four classes apart and prints the price table date", async () => {
  const home = tempDir();
  const store = openStore(home);
  store.insertSession(session("s3"), { at: START });
  store.recordSegmentMessages("s3", [
    {
      id: "a",
      model: "m",
      tool: "fake",
      at: START + 1,
      usage: usage(1_000_000, 2_000_000, 3_000_000, 4_000_000),
    },
  ]);
  store.close();
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      usage: {
        prices: { fake: { m: { input: 1, cache_read: 0.5, cache_write: 2, output: 10 } } },
      },
    }),
  );
  const out = await metrics(home);
  // 1*1 + 2*0.5 + 3*2 + 4*10 = 48
  expect(out).toContain(
    "cost role-model engineer/m: $48.0000  1 turns  input $1.0000  cache read $1.0000  cache write $6.0000  output $40.0000",
  );
  expect(out).toContain("cost price table date: 2026-11-27");
});

test("a turn row stores its tool and CLI version, for claude and codex", async () => {
  const mod = await import("../../../src/sessions/codex/transcript.ts").catch(() => null);
  expect(mod?.codexMessages).toBeDefined();
  const line = (type: string, payload: object, ts = "2026-11-27T10:00:01.000Z") =>
    JSON.stringify({ timestamp: ts, type, payload });
  const rollout = [
    line("session_meta", { cli_version: "0.159.2" }),
    line("turn_context", { model: "gpt-6-luna" }),
    line("event_msg", {
      type: "token_count",
      info: {
        total_token_usage: { total_tokens: 120 },
        last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 },
      },
    }),
  ].join("\n");
  const codex = mod?.codexMessages(rollout) ?? [];
  const seg = await import("../../../src/sessions/claude/segments.ts");
  const claude = seg.timedMessages([
    {
      path: "a.jsonl",
      text: JSON.stringify({
        type: "assistant",
        timestamp: "2026-11-27T10:00:02.000Z",
        version: "2.1.330",
        message: { id: "m1", model: SONNET, usage: { input_tokens: 3, output_tokens: 4 } },
      }),
    },
  ]);
  const home = tempDir();
  const store = openStore(home);
  store.insertSession(session("cl", { runtime: "claude" }), { at: 0 });
  store.insertSession(session("cx", { runtime: "codex" }), { at: 0 });
  store.recordSegmentMessages("cl", claude);
  store.recordSegmentMessages("cx", codex);
  expect(store.sessionTurns("cl").map((t) => [t.tool, t.cli_version, t.model])).toEqual([
    ["claude", "2.1.330", SONNET],
  ]);
  expect(store.sessionTurns("cx").map((t) => [t.tool, t.cli_version, t.model])).toEqual([
    ["codex", "0.159.2", "gpt-6-luna"],
  ]);
  expect(store.sessionTurns("cx")[0]).toMatchObject({
    input_tokens: 60,
    cache_read_tokens: 40,
    output_tokens: 20,
  });
  store.close();
});

test("a worker turn reaches HQ's database with the transcript's own model, not the launch model", async () => {
  const seg = await import("../../../src/sessions/claude/segments.ts");
  const turns = seg.timedMessages([
    {
      path: "a.jsonl",
      text: JSON.stringify({
        type: "assistant",
        timestamp: new Date(START + 5).toISOString(),
        version: "2.1.330",
        message: { id: "w1", model: OPUS, usage: { input_tokens: 7, output_tokens: 9 } },
      }),
    },
  ]);
  const reply = (body: object) => ran(0, `${JSON.stringify({ session_id: SID, ...body })}\n`);
  const transport = routedTransport(({ argv }) => {
    if (argv[2] === "messages") return reply({ result: "ok", messages: turns });
    if (argv[2] === "status")
      return reply({ result: "running", name: `eng:${SID}`, handle: SID, cwd: "/x" });
    return reply({ result: "ok", usage: null, buckets: null });
  });
  const { workerClient } = await import("../../../src/remote/worker.ts");
  const { runnerFor } = await import("../../../src/sessions/remote-runner.ts");
  const { StubRunner } = await import("../../helpers/stub-runner.ts");
  const lifecycle = await import("../../../src/sessions/lifecycle.ts");
  const home = tempDir();
  const store = openStore(home);
  // The launch model differs from the turn's model.
  store.insertSession({ ...session(SID), launch_model: SONNET }, { at: START });
  const clock = new FakeClock(NOW);
  const refreshing = lifecycle.refreshSessions({
    store,
    runner: new StubRunner(),
    runnerFor: () => runnerFor("w1", workerClient(transport), new StubRunner()),
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: join(tempDir(), "waits"),
    typeInto: async () => null,
  });
  for (let i = 0; i < 20; i++) {
    await new Promise<void>((r) => setImmediate(r));
    clock.advance(1000);
  }
  await refreshing;
  expect(typeof store.sessionTurns).toBe("function");
  expect(store.sessionTurns(SID)).toMatchObject([
    { model: OPUS, tool: "claude", cli_version: "2.1.330" },
  ]);
  expect(store.sessionTurns(SID)).toHaveLength(1);
  store.close();
});
