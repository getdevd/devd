/** A store, a price table and a tick context for the spend tests: fake clock, fake rows, no network. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import type { Config } from "../../src/core/config.ts";
import { Store } from "../../src/core/store.ts";
import { newTally, type TickCtx } from "../../src/tick/pass.ts";
import { fakeFactory } from "./fake-tracker.ts";
import { StubRunner } from "./stub-runner.ts";
import { tempDir } from "./tmp.ts";

export const SPEND_NOW = Date.UTC(2026, 10, 28, 12);
export const MIN = 60_000;
export const HOUR = 3_600_000;

/** USD per million input tokens of the two fake models; every other rate is 0. */
const PRICE_PER_M: Readonly<Record<string, number>> = { "m-hi": 10, "m-lo": 2 };

const never = async (): Promise<never> => {
  throw new Error("no such call");
};

export function spendRig(config: Config = {}) {
  const home = tempDir();
  const clock = new FakeClock(SPEND_NOW);
  mkdirSync(join(home, ".devd"), { recursive: true });
  const rows = Object.entries(PRICE_PER_M).map(([model, input]) =>
    JSON.stringify({
      provider: "anthropic",
      model,
      effective_from: "2026-01-01",
      input,
      cache_write: 0,
      cache_read: 0,
      output: 0,
      source: "test",
    }),
  );
  writeFileSync(join(home, ".devd", "prices.json"), `{"rows":[\n${rows.join(",\n")}\n]}\n`);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new StubRunner();
  let n = 0;
  const session = (name: string, role: "engineer" | "em" | "tl", card: string | null) => {
    const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
    store.insertSession(
      {
        session_id: id,
        name,
        role,
        card_id: card,
        project: role === "em" ? null : "p",
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: home,
        status: "running",
        started_at: SPEND_NOW - 10 * HOUR,
      },
      { at: SPEND_NOW - 10 * HOUR },
    );
    runner.status_.set(id, "running");
    return id;
  };
  let turn = 0;
  /** One turn of `millionInput` million input tokens, `agoMin` minutes before now. */
  const turnOf = (id: string, model: string, millionInput: number, agoMin = 1) =>
    store.recordSegmentMessages(id, [
      {
        id: `t${++turn}`,
        model,
        tool: "claude",
        cli_version: "1",
        at: SPEND_NOW - agoMin * MIN,
        usage: {
          input_tokens: millionInput * 1_000_000,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 0,
        },
      },
    ]);
  const told: string[] = [];
  const ctx = (): TickCtx => ({
    config,
    env: { HOME: home },
    tracker: fakeFactory({}).factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner, lockDir: join(home, "locks"), rolesDir: join(home, "roles") },
    version: "0",
    seams: {
      scan: never,
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
    },
    tell: async (argv) => {
      told.push(argv.join(" "));
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  return { home, clock, store, runner, session, turnOf, ctx, told };
}
