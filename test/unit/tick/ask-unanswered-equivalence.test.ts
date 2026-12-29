import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { AuditCtx, Bound, Finding } from "../../../src/tick/audit.ts";
import { runAudit } from "../../../src/tick/audit.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * Today's `ask-unanswered` check, before the SQL method: a `messagesOf(["em"])` scan filtered
 * and checked with `hasReply`. Kept here only to prove the new check gives the same findings.
 */
function legacyAskUnanswered(store: Store, now: number): Finding[] {
  const ASK_UNANSWERED_MS = 5 * 60_000;
  const tls = store.runningSessions().filter((s) => s.role === "tl");
  const out: Finding[] = [];
  const asks = store
    .messagesOf(["em"])
    .filter(
      (m) => m.to_addr === "em" && m.type === "ask" && m.created_at <= now - ASK_UNANSWERED_MS,
    )
    .filter((m) => !store.hasReply(m.id));
  for (const m of asks) {
    const tl = tls.find((s) => s.session_id === m.from_addr);
    const name = m.from_addr.startsWith("tl:") ? m.from_addr : tl?.name;
    if (name === undefined) continue;
    out.push({
      key: `ask-unanswered:${m.id}`,
      kind: "ask-unanswered",
      session: null,
      card: null,
      owner: "owner",
      detail: `${name} waits on ask ${m.id}: ${m.text.slice(0, 80)}`,
    });
  }
  return out;
}

const MIN = 60_000;
const T0 = 1_800_000_000_000;

function ctxFor(store: Store, clock: FakeClock): AuditCtx {
  return {
    store,
    failed: false,
    tally: newTally(),
    config: Config.parse({}),
    life: { clock, runner: new StubRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
}

async function findingsFor(store: Store, clock: FakeClock): Promise<Finding[]> {
  const ctx = ctxFor(store, clock);
  const bound: Bound = async (work) => ({ done: true, value: await work });
  const found = await runAudit(ctx, bound);
  return found.filter((f) => f.kind === "ask-unanswered");
}

/** Seeds asks to `em` just before, at and after the age limit, with and without a reply
 * (including a reply from `auto:em`), and a plain message to `em` that must never be a finding. */
function seed(store: Store, clock: FakeClock): void {
  store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:early",
    to: "em",
    text: "well before the limit",
  });
  clock.advance(MIN);
  store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:at",
    to: "em",
    text: "right at the limit",
  });
  const answered = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:answered",
    to: "em",
    text: "replied",
  });
  store.answerMessage(answered, "em", "handled");
  const autoAnswered = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:auto-answered",
    to: "em",
    text: "replied by auto:em",
  });
  store.answerMessage(autoAnswered, "auto:em", "handled");
  store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:chatty",
    to: "em",
    text: "just a tell",
  });
  clock.advance(5 * MIN);
  store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:fresh",
    to: "em",
    text: "not due yet",
  });
}

describe("ask-unanswered audit equivalence", () => {
  test("the real check gives the same findings as the legacy formula", async () => {
    const clockA = new FakeClock(T0);
    const openedA = Store.open(join(tempDir(), "a.db"), clockA);
    if (!openedA.ok) throw new Error(openedA.error.kind);
    const storeA = openedA.value;
    seed(storeA, clockA);

    const clockB = new FakeClock(T0);
    const openedB = Store.open(join(tempDir(), "b.db"), clockB);
    if (!openedB.ok) throw new Error(openedB.error.kind);
    const storeB = openedB.value;
    seed(storeB, clockB);

    const real = await findingsFor(storeA, clockA);
    const legacy = legacyAskUnanswered(storeB, clockB.now());
    expect(real).toEqual(legacy);
    expect(real).toHaveLength(2);
  });
  test("an ask the EM session answered or the owner settled gives no finding; an open ask does", async () => {
    const clock = new FakeClock(T0);
    const opened = Store.open(join(tempDir(), "c.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const open = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:open",
      to: "em",
      text: "open",
    });
    const replied = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:replied",
      to: "em",
      text: "r",
    });
    // The EM answers from its session id, not from the address "em".
    store.answerMessage(replied, "5f0c1f6e-0000-4000-8000-000000000001", "handled");
    const settled = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:settled",
      to: "em",
      text: "s",
    });
    store.appendEvent("ask.settled", { message: settled });
    clock.advance(6 * MIN);

    const keys = (await findingsFor(store, clock)).map((f) => f.key);
    expect(keys).toEqual([`ask-unanswered:${open}`]);
    store.closeAsks();
    expect((await findingsFor(store, clock)).map((f) => f.key)).toEqual(keys);
  });
});
