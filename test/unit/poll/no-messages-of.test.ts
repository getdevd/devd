import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import type { AuditCtx, Bound } from "../../../src/tick/audit.ts";
import { runAudit } from "../../../src/tick/audit.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { spyMessageRowParses } from "../../helpers/message-row-spy.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Counts calls to `Store.prototype.messagesOf` from the given source file while `run`
 * executes. Both callers wrap their store reads in a `catch` that swallows a thrown error,
 * so a count survives a regression that a thrown error would not. */
async function callsToMessagesOfFrom(
  sourceFile: string,
  run: () => Promise<void>,
): Promise<number> {
  const original = Store.prototype.messagesOf;
  let calls = 0;
  Store.prototype.messagesOf = function (this: Store, ...args: [readonly string[]]) {
    const caller = new Error().stack?.split("\n")[2] ?? "";
    if (caller.includes(sourceFile)) calls += 1;
    return Reflect.apply(original, this, args);
  };
  try {
    await run();
  } finally {
    Store.prototype.messagesOf = original;
  }
  return calls;
}

const MIN = 60_000;
const T0 = 1_800_000_000_000;

describe("neither caller reads messagesOf", () => {
  test("escalateAsks reads only ask rows and their replies", async () => {
    const home = homeWith({ projects: { devd: { repo: tempDir() } } });
    const loaded = loadConfig(join(home, ".devd", "config.json"));
    if (!loaded.ok) throw new Error("config");
    const config = loaded.value;
    const clock = new FakeClock(T0);
    const opened = Store.open(join(tempDir(), "d.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;

    // A mix that today's code would have scanned as plain messages: asks to and from
    // levels, plain tells to a level, and a session-to-session reply from another address.
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: "tl:devd",
      text: "tell",
    });
    const id = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:MOX-1",
      to: "tl:devd",
      text: "ask",
    });
    const answered = store.answerMessage(id, "some-other-session", "answer");
    expect(answered.ok).toBe(true);
    const replyId = answered.ok ? answered.value : -1;
    clock.advance(31 * MIN);

    const spy = spyMessageRowParses();
    const calls = await callsToMessagesOfFrom("/src/poll/poll.ts", () =>
      pollOnce({
        store,
        clock,
        config,
        env: {},
        tracker: () => {
          throw new Error("no tracker");
        },
      }).then(() => undefined),
    );
    spy.restore();
    expect(calls).toBe(0);
    // The only `message`-type row escalateAsks may parse is the reply to its own ask.
    const messageRows = spy.rows().filter((r) => r.type === "message");
    for (const r of messageRows) expect(r.id).toBe(replyId);
  });

  test("the ask-unanswered audit check reads only asks to em", async () => {
    const clock = new FakeClock(T0);
    const opened = Store.open(join(tempDir(), "d.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "tell",
    });
    const id = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "ask",
    });
    clock.advance(6 * MIN);

    const ctx: AuditCtx = {
      store,
      failed: false,
      tally: newTally(),
      config: Config.parse({}),
      life: { clock, runner: new StubRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    const bound: Bound = async (work) => ({ done: true, value: await work });

    let found: Awaited<ReturnType<typeof runAudit>> = [];
    const calls = await callsToMessagesOfFrom("/src/tick/audit.ts", async () => {
      found = await runAudit(ctx, bound);
    });
    expect(calls).toBe(0);
    expect(found.filter((f) => f.kind === "ask-unanswered").map((f) => f.key)).toEqual([
      `ask-unanswered:${id}`,
    ]);
  });
});
