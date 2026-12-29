/** The tick probes a provider held with no reset time, once per interval, and never otherwise. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { activeHold, appendHold } from "../../../src/core/provider-hold.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storeHolds } from "../../../src/gates/review/held.ts";
import type { ReviewerError, ReviewerReply } from "../../../src/gates/review/reviewer.ts";
import { limitProbe, PROBE_PROMPT } from "../../../src/tick/limit-probe.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T10 = Date.UTC(2026, 11, 24, 10, 0, 0);
const at = (h: number, m: number) => Date.UTC(2026, 11, 24, h, m);

function world(answer: () => Result<ReviewerReply, ReviewerError>) {
  const clock = new FakeClock(T10);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const holds = storeHolds({ store: () => store, clock, hq: false, probeMinutes: 30 });
  const reviewer = new FakeReviewer(answer);
  const ctx = {
    config: Config.parse({ claude_model: "m" }),
    life: { clock },
    store,
    limitProbe: reviewer.factory(),
    logger: new MemoryLogger(clock),
  };
  const go = (t: number) => clock.advance(t - clock.now());
  return { clock, store, holds, reviewer, ctx, go };
}

const reply = () => ok<ReviewerReply>({ message: "ok", usage: null });
const failure = (detail: string) => () =>
  err<ReviewerError>({ kind: "process-failed", detail, usage: null });

describe("limitProbe", () => {
  test("makes no call before probe_at", async () => {
    const w = world(reply);
    w.holds.note("claude", "Claude usage limit reached", "review");
    w.go(at(10, 29) + 59_000);
    await limitProbe(w.ctx);
    expect(w.reviewer.prompts).toHaveLength(0);
  });

  test("releases the hold with probe-ok on a reply, with the probe prompt and no schema", async () => {
    const w = world(reply);
    w.holds.note("claude", "Claude usage limit reached", "review");
    w.go(at(10, 30));
    await limitProbe(w.ctx);
    expect(w.reviewer.prompts).toEqual([PROBE_PROMPT]);
    expect(w.reviewer.optionsGiven[0]?.schema).toBeUndefined();
    expect(w.reviewer.modelsGiven).toEqual(["latest"]);
    expect(activeHold(w.store, "claude", w.clock.now())).toBeNull();
    expect(w.store.eventsOfKind("provider.released")[0]?.data.reason).toBe("probe-ok");
  });

  test("keeps the hold on a limit text, moves probe_at on by the interval and calls once", async () => {
    const w = world(failure("Claude usage limit reached"));
    w.holds.note("claude", "Claude usage limit reached", "review");
    w.go(at(10, 30));
    await limitProbe(w.ctx);
    expect(w.reviewer.prompts).toHaveLength(1);
    expect(activeHold(w.store, "claude", w.clock.now())?.probe_at).toBe(at(11, 0));
    await limitProbe(w.ctx);
    expect(w.reviewer.prompts).toHaveLength(1);
  });

  test("releases the hold with probe-failed-open on any other failure", async () => {
    const w = world(failure("network unreachable"));
    w.holds.note("claude", "Claude usage limit reached", "review");
    w.go(at(10, 30));
    await limitProbe(w.ctx);
    expect(activeHold(w.store, "claude", w.clock.now())).toBeNull();
    expect(w.store.eventsOfKind("provider.released")[0]?.data.reason).toBe("probe-failed-open");
  });

  test("never probes a hold with a known reset", async () => {
    const w = world(reply);
    w.holds.note("claude", "You've hit your limit ∙ resets 3pm (UTC)", "review");
    w.go(at(14, 0));
    await limitProbe(w.ctx);
    expect(w.reviewer.prompts).toHaveLength(0);
  });

  test("leaves a newer manual hold alone when the probe replied meanwhile", async () => {
    const w = world(() => {
      appendHold(w.store, {
        tool: "claude",
        until: null,
        probe_at: at(11, 0),
        source: "manual",
        text: "",
      });
      return reply();
    });
    w.holds.note("claude", "Claude usage limit reached", "review");
    w.go(at(10, 30));
    await limitProbe(w.ctx);
    expect(activeHold(w.store, "claude", w.clock.now())?.source).toBe("manual");
    expect(w.store.eventsOfKind("provider.released")).toHaveLength(0);
  });
});
