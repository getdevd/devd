/** One pass closes a card blocker whose cause ended: the card ended, a verdict, a spec PASS or a session. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { type BlockerSpec, openBlocker } from "../../../src/tick/blocker.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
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

function endsWorld() {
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

describe("blocker ending events", () => {
  test("each row of the table closes with its fact and closing kind", async () => {
    const w = endsWorld();
    const rows = [
      { card: "AGX-1", cause: "admit.no-spec-pass", fact: "card-done", kind: "card-ended" },
      { card: "AGX-2", cause: "spec-review.origin", fact: "card-canceled", kind: "card-ended" },
      { card: "AGX-3", cause: "pmv.cause-invalid", fact: "verdict", kind: "tl-fix" },
      { card: "AGX-4", cause: "spec-review.cap", fact: "spec-pass", kind: "tl-fix" },
      { card: "AGX-5", cause: "card-failed.spawn", fact: "session-start", kind: "tl-fix" },
      { card: "AGX-6", cause: "stop-overdue", fact: "card-done", kind: "card-ended" },
    ];
    const blockers = rows.map((r) => w.open(r.card, r.cause));
    w.clock.advance(MIN);
    w.done("AGX-1", "done");
    w.done("AGX-2", "canceled");
    w.verdict("AGX-3");
    w.specPass("AGX-4");
    w.session("AGX-5", "s5");
    w.done("AGX-6", "done");
    await blockerPass(w.ctx);
    rows.forEach((r, i) => {
      expect(w.store.getBlocker(blockers[i]?.id ?? 0)).toMatchObject({
        state: "closed",
        closing_fact: `ending event: ${r.fact}`,
        closing_kind: r.kind,
      });
    });
  });

  test("an ending event older than the blocker closes nothing", async () => {
    const w = endsWorld();
    w.verdict("AGX-3");
    w.specPass("AGX-4");
    w.session("AGX-5", "s5");
    w.clock.advance(MIN);
    const open = [
      w.open("AGX-3", "pmv.report-invalid"),
      w.open("AGX-4", "spec-review.removal"),
      w.open("AGX-5", "card-failed.spawn"),
    ];
    await blockerPass(w.ctx);
    for (const b of open) expect(w.store.getBlocker(b.id)?.state).not.toBe("closed");
  });
});
