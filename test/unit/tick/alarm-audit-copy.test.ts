/** A finding with a copy for another recipient stores each message with its own alarm event. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { type AuditCtx, deliver, type Finding } from "../../../src/tick/audit.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("each recipient has its own subject and event, and a second delivery stores nothing", async () => {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const ctx: AuditCtx = {
    store,
    config: Config.parse({ tick: { triage: { daily_cap: 0 } } }),
    life: { clock, runner: new StubRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
    tally: newTally(),
    failed: false,
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const found: Finding = {
    key: "ready-no-engineer:A-1",
    kind: "ready-no-engineer",
    session: null,
    card: null,
    owner: "tl:p",
    also: ["em"],
    detail: "A-1 is ready",
  };
  expect(await deliver(ctx, found)).toBe(true);
  expect(await deliver(ctx, found)).toBe(false);
  const events = store.eventsOfKind("alarm.state");
  expect(events.map((e) => e.data.subject)).toEqual([found.key, `${found.key}>em`]);
  const ids = events.map((e) => Number(e.data.message));
  expect(ids.map((id) => store.getMessage(id)?.to_addr)).toEqual(["tl:p", "em"]);
  expect(store.auditSent(found.key)).not.toBeNull();
});
