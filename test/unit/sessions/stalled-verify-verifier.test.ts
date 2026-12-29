import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { tellStalledVerifies } from "../../../src/sessions/stalled-verify.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Two running sessions of one card on this machine, each idle for 400 s, with no verify marker. */
async function alarmsFor(verifier: boolean): Promise<number> {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "s1",
    name: verifier ? "ver:A-1" : "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
    ...(verifier ? { verifier: true } : {}),
  });
  const runner = new StubRunner();
  runner.idle = async () => ok(400);
  await tellStalledVerifies({ store, runner, clock, lockDir: join(tempDir(), "locks") });
  return store.messagesOf(["tl:p1", "owner"]).filter((m) => m.text.includes("no activity")).length;
}

test("a running verifier with 400 idle seconds and no verify marker gives no alarm", async () => {
  expect(await alarmsFor(true)).toBe(0);
});

test("an Engineer in the same state gives one alarm", async () => {
  expect(await alarmsFor(false)).toBe(1);
});
