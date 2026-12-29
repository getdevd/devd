/** An unchanged alert is sent once, open, acked or closed, at any age; a change of its state sends it. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { type AuditCtx, deliver, type Finding } from "../../../src/tick/audit.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;

test("audit sends an unchanged alert once, then on a change of its state", async () => {
  const clock = new FakeClock(1_800_000_000_000);
  const home = homeWith({});
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const ctx: AuditCtx = {
    store,
    config: Config.parse({}),
    life: { clock, runner: new StubRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
    tally: newTally(),
    failed: false,
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const found = (detail: string): Finding => ({
    key: "long-wait:s1",
    kind: "long-wait",
    session: null,
    card: "A-1",
    owner: "owner",
    detail,
  });
  // The route table sends this kind to the EM.
  const count = () => store.messagesOf(["em"]).length;
  for (let i = 0; i < 3; i++) {
    await deliver(ctx, found("pane still"));
    clock.advance(7 * HOUR);
  }
  expect(count()).toBe(1);
  await deliver(ctx, found("pane changed"));
  expect(count()).toBe(2);
  // An acked message is the handler's answer to that state: the same state is not sent again.
  const second = store.messagesOf(["em"])[1];
  if (second === undefined) throw new Error("no message");
  expect(store.ackMessages([second.id], ["em"]).ok).toBe(true);
  clock.advance(7 * HOUR);
  await deliver(ctx, found("pane changed"));
  expect(count()).toBe(2);
  // A state that returns to an older text is a change, and is sent.
  await deliver(ctx, found("pane still"));
  expect(count()).toBe(3);
  // With the sent record gone, the alarm state still decides.
  store.forgetAuditSent([]);
  await deliver(ctx, found("pane still"));
  expect(count()).toBe(3);
});
