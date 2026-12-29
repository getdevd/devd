/**
 * The detached `devd done-handoff` on a worker has no DEVD_SESSION_ID. It reaches HQ with
 * the DEVD_HANDOFF_* variables, so HQ's landing facts decide, and it still refuses to run
 * inside the session it would stop.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { type CardRow, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { HQ_SSH, HqWorld, SID } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The secret the stored hash of each test session is of; the detached call carries it. */
const SECRET = "test-secret";
const unexpected = async (): Promise<never> => {
  throw new Error("not expected");
};

class FakeRunner implements SessionRunner {
  stops = 0;
  start = unexpected;
  resume = unexpected;
  usage: SessionRunner["usage"] = async () => ok(null);
  buckets: SessionRunner["buckets"] = async () => ok(null);
  idle = unexpected;
  pane = unexpected;
  sendKeys = unexpected;
  activity = unexpected;
  machineSessions = unexpected;
  outsideWork = unexpected;
  detach = unexpected;
  once = unexpected;
  status: SessionRunner["status"] = async () => ok("running");
  stop: SessionRunner["stop"] = async () => {
    this.stops++;
    return ok("stopped");
  };
}

const card = (merge_time: number | null): CardRow => ({
  card_id: CardId.parse("A-1"),
  repo: "/r/r",
  card_class: null,
  spawn_time: 1,
  merge_time,
  wall_time_ms: null,
  input_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  output_tokens: null,
});

const HANDOFF_ENV = {
  DEVD_HANDOFF_SESSION_ID: SID,
  DEVD_HANDOFF_ROLE: "engineer",
  DEVD_HANDOFF_CARD: "A-1",
};

function setup(hqLanded: boolean) {
  const clock = new FakeClock(5_000);
  const world = new HqWorld(clock);
  world.store((s) => {
    s.upsertCard(card(hqLanded ? 1_000 : null));
    if (hqLanded) s.recordLanding(CardId.parse("A-1"), "a".repeat(40));
  });
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", hq: HQ_SSH }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const local = opened.value;
  // The worker's own store: the session, the card.done event, an unused handoff, no landing.
  local.insertSession({
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: SID,
    cwd: join(home, "wt"),
    status: "running",
    started_at: 1,
  });
  local.setSessionSecretHash(SID, hashSessionSecret(SECRET));
  const event = local.appendEvent("card.done", { card: "A-1", session: SID });
  local.createHandoff({
    handoff_id: "h-1",
    card_id: "A-1",
    session_id: SID,
    attempt: local.sessionAttempt(SID),
    form: "done",
    event_id: event,
  });
  const runner = new FakeRunner();
  const handoff = async (env: Record<string, string>) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_SESSION_SECRET: SECRET, ...env },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => "",
      transport: world,
    };
    return { code: await main(["done-handoff", "h-1"], deps), out, err };
  };
  return { world, local, runner, handoff };
}

describe("devd done-handoff on a worker", () => {
  test("the handoff variables reach HQ, whose landing lets the stop run", async () => {
    const t = setup(true);
    const res = await t.handoff(HANDOFF_ENV);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(res.out.startsWith("done A-1: stopped")).toBe(true);
    expect(t.runner.stops).toBe(1);
    expect(t.local.getHandoff("h-1")?.used_at).not.toBeNull();
    expect(t.local.getSession(SID)).toMatchObject({ status: "gone", exit_reason: "done" });
    expect(t.world.calls.length).toBeGreaterThan(0);
    expect(t.world.calls.some((c) => c.argv.includes(`DEVD_SESSION_ID=${SID}`))).toBe(true);
  });

  test("without the variables the worker's own store has no landing and nothing stops", async () => {
    const t = setup(true);
    const res = await t.handoff({});
    expect(res.code).toBe(1);
    expect(res.err).toContain("has not landed");
    expect(t.runner.stops).toBe(0);
    expect(t.local.getHandoff("h-1")?.used_at).toBeNull();
  });

  test("a handoff run inside its own session is refused", async () => {
    const t = setup(true);
    const res = await t.handoff({ DEVD_SESSION_ID: SID });
    expect(res.code).toBe(1);
    expect(res.err).toContain("runs inside the session it would stop");
    expect(t.runner.stops).toBe(0);
  });

  test("an HQ without the landing decides: not done", async () => {
    const t = setup(false);
    const res = await t.handoff(HANDOFF_ENV);
    expect(res.code).toBe(1);
    expect(res.err).toContain("has not landed");
    expect(t.runner.stops).toBe(0);
  });
});
