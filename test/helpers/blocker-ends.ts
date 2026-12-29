/** A store, a pass context and helpers to seed card blockers and their ending events. */
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import type { Config } from "../../src/core/config.ts";
import { Store } from "../../src/core/store.ts";
import { type BlockerSpec, openBlocker } from "../../src/tick/blocker.ts";
import type { TickCtx } from "../../src/tick/pass.ts";
import { loose } from "./loose.parser.ts";
import { tempDir } from "./tmp.ts";

const START = 1_800_000_000_000;
export const MIN = 60_000;
const config: Config = {
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
    },
  },
  projects: { p: { repo: "/r/p", connection: "c" } },
};

export function endsWorld() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const ctx = loose<TickCtx>({
    config,
    env: { K: "key" },
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: { errors: 0, errorEvents: 0 },
    seams: {},
  });
  const open = (card: string, cause: string, extra: Partial<BlockerSpec> = {}) =>
    openBlocker(store, {
      card,
      project: "p",
      cause,
      detail: "d",
      remedy: { kind: "none" },
      check: { kind: "holder-answer" },
      ...extra,
    }).blocker;
  const session = (card: string, id: string) =>
    store.insertSession({
      session_id: id,
      name: `eng:${id}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: clock.now(),
    });
  const specPass = (card: string, round = 1) =>
    store.addSpecReview({
      card_id: card,
      round,
      verdict: "PASS",
      reply: "VERDICT: PASS",
      draft_sha256: "a",
      draft: "d",
      design_sha256: null,
      design_updated_at: null,
    });
  const verdict = (card: string) => store.appendEvent("pmv.verdict", { card });
  const done = (card: string, to: "done" | "canceled") =>
    store.setCardStage(card, "todo", to, "seed", { connection: "c" });
  return { clock, store, ctx, open, session, specPass, verdict, done };
}
