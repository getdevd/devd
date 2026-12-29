import { expect } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import { Config } from "../../src/core/config.ts";
import { err, ok, type Result } from "../../src/core/result.ts";
import { Store } from "../../src/core/store.ts";
import type { SessionError, SessionRef } from "../../src/sessions/runner.ts";
import type { AuditCtx, Bound } from "../../src/tick/audit.ts";
import { TickCalls } from "../../src/tick/calls.ts";
import { newTally } from "../../src/tick/pass.ts";
import { alarmLines, failingSends } from "./alarm-messages.ts";
import { StubRunner } from "./stub-runner.ts";
import { tempDir } from "./tmp.ts";

export const START = Date.UTC(2027, 0, 10, 12, 0, 0);
export const ENG = "00000000-0000-4000-8000-0000000000e1";
export const ENG2 = "00000000-0000-4000-8000-0000000000e2";
export const TL = "00000000-0000-4000-8000-0000000000a1";
const PROVIDER = "fake";

/** Loads the audit and the registry inside the test, so a base without them fails by assertion. */
export async function triageModules() {
  const audit = await import("../../src/tick/audit.ts").catch(() => null);
  const reg = await import("../../src/tick/triage-providers/index.ts").catch(() => null);
  expect(reg?.triageProviders).toBeDefined();
  if (audit === null || reg === null) throw new Error("no triage modules");
  return { runAudit: audit.runAudit, triageProviders: reg.triageProviders };
}

type Triage = { provider?: string; model?: string; daily_cap?: number };

/**
 * A tick audit over a store, a fake clock and a fake pane source. `provider` is registered in
 * the registry as `fake` and records each prompt it gets; `answers` holds what it returns
 * next (an Error is thrown, a function is called).
 */
export function triageWorld(triage: Triage = {}, dbPath = join(tempDir(), "d.db")) {
  const failure = { on: false };
  const clock = new FakeClock(START);
  const open = (): Store => {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error("store");
    return opened.value;
  };
  let store = open();
  const panes = new Map<string, string>();
  const prompts: string[] = [];
  const answers: (string | Error | (() => Promise<string>))[] = [];
  const sent = alarmLines(() => store, "audit-");
  const keys: string[] = [];
  class PaneRunner extends StubRunner {
    override async pane(ref?: SessionRef): Promise<Result<string, SessionError>> {
      const text = panes.get(ref?.sessionId ?? "");
      return text === undefined ? err({ kind: "start-failed", detail: "no pane" }) : ok(text);
    }
  }
  const runner = new PaneRunner();
  runner.sendKeys = async (ref, key) => {
    keys.push(`${ref?.sessionId ?? ""}|${String(key)}`);
    return ok(undefined);
  };
  const config = () =>
    Config.parse({
      tick: { triage: { provider: PROVIDER, ...triage } },
    });
  const ctx = (): AuditCtx => ({
    store: failingSends(store, failure),
    config: config(),
    life: { clock, runner, store, lockDir: tempDir(), rolesDir: tempDir() },
    tally: newTally(),
    failed: false,
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    calls: new TickCalls(clock),
    triageLog: (r) => logs.push(r),
  });
  const bound: Bound = async (work) => ({ done: true, value: await work });
  const fail = {
    get send() {
      return failure.on;
    },
    set send(on: boolean) {
      failure.on = on;
    },
  };
  const session = (id: string, role: "engineer" | "tl" | "em", card: string | null = null) => {
    store.insertSession({
      session_id: id,
      name: { engineer: `eng:${card}`, tl: "tl:p", em: "em" }[role],
      role,
      card_id: card,
      project: role === "em" ? null : "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
    });
    panes.set(id, `${id} line\n`);
  };
  /** One audit pass; the provider is `impl`, or the queued-answer fake, as the `fake` registry entry. */
  async function pass(impl?: (prompt: string) => Promise<string>): Promise<void> {
    const { runAudit, triageProviders } = await triageModules();
    triageProviders[PROVIDER] =
      impl ??
      (async (prompt) => {
        prompts.push(prompt);
        const next = answers.shift();
        if (next === undefined) throw new Error("no answer queued");
        if (next instanceof Error) throw next;
        return typeof next === "function" ? next() : next;
      });
    try {
      await runAudit(ctx(), bound);
    } finally {
      delete triageProviders[PROVIDER];
    }
  }
  const logs: unknown[] = [];
  return {
    ctx,
    clock,
    runner,
    logs,
    panes,
    prompts,
    answers,
    sent,
    keys,
    fail,
    session,
    pass,
    config,
    get store() {
      return store;
    },
    /** A pass that records the panes, then 2 minutes with no change: the next pass sees them idle. */
    settle: async () => {
      await pass();
      clock.advance(IDLE);
    },
    /** A restart of the tick: the same database file, a new store object. */
    restart: () => {
      store.close();
      store = open();
    },
  };
}

/** One batched answer giving `state` for `id` alone. */
export const say = (state: string, reason = "because", id = ENG) =>
  JSON.stringify({ verdicts: [{ id, state, reason }] });

/** One batched answer with the given items as they are. */
export const sayAll = (...items: unknown[]) => JSON.stringify({ verdicts: items });

/** How long a pane must stand unchanged before triage reads it. */
export const IDLE = 2 * 60_000;
