import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { openWaitStops } from "../../../src/tick/open-wait.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { stopWaiting, wakeText } from "../../../src/tick/wait-stop.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const ENG = "00000000-0000-4000-8000-000000000011";
const VER = "00000000-0000-4000-8000-000000000012";

function world() {
  const dir = tempDir("devd-wait-msg-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new StubRunner();
  // No background job of the session runs.
  runner.activity = async () => ok({ quiet_s: 0, tool_running: false });
  const add = (id: string, name: string, card: string, verifier: boolean) => {
    store.insertSession({
      session_id: id,
      name,
      role: "engineer",
      card_id: card,
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: dir,
      status: "running",
      started_at: 1_000,
      ...(verifier ? { verifier: true } : {}),
    });
    runner.status_.set(id, "running");
  };
  add(ENG, "eng:A-1", "A-1", false);
  add(VER, "eng:B-1", "B-1", true);
  const life = { store, runner, clock, lockDir: join(dir, "l"), rolesDir: join(dir, "r") };
  const ctx = () => ({
    store,
    life,
    tally: newTally(),
    failed: false,
    calls: new TickCalls(clock),
  });
  const tell = (to: string, text: string) =>
    store.addMessage({ kind: "session-tell", type: "message", from: "tl:p1", to, text });
  /** The wake text each stopped session is resumed with once its wait has ended. */
  const resumeAll = async () => {
    const got = new Map<string, string>();
    clock.advance(31 * MIN);
    for (const stop of openWaitStops(ctx()).values()) {
      const session = store.getSession(stop.session);
      if (session !== null) got.set(stop.session, wakeText(ctx(), session, stop, "deadline"));
    }
    return got;
  };
  return { store, clock, ctx, tell, resumeAll };
}

const count = (text: string | undefined, needle: string) => (text ?? "").split(needle).length - 1;

test("a message before, at and after the stop reaches the resume once; a read one does not", async () => {
  const w = world();
  w.store.setWait(ENG, "a build", 30);
  const before = w.tell(ENG, "m-before");
  const read = w.tell(ENG, "m-read");
  w.store.ackMessages([read], [ENG, "eng:A-1"]);
  w.clock.advance(1000);
  const same1 = w.tell(ENG, "m-same-1");
  await stopWaiting(w.ctx(), "p1");
  const same2 = w.tell(ENG, "m-same-2");
  w.clock.advance(1000);
  const after1 = w.tell(ENG, "m-after-1");
  const after2 = w.tell(ENG, "m-after-2");
  expect([before, same1, same2, after1, after2].every((id) => id > 0)).toBe(true);
  const text = (await w.resumeAll()).get(ENG);
  for (const m of ["m-before", "m-same-1", "m-same-2", "m-after-1", "m-after-2"])
    expect(count(text, m)).toBe(1);
  expect(count(text, "m-read")).toBe(0);
});

test("a second wait carries none of the first batch, only a newer message", async () => {
  const w = world();
  w.store.setWait(ENG, "a build", 30);
  const first = w.tell(ENG, "m-first");
  await stopWaiting(w.ctx(), "p1");
  expect(count((await w.resumeAll()).get(ENG), "m-first")).toBe(1);
  w.store.ackMessages([first], [ENG, "eng:A-1"]);
  w.store.markSessionResumed(ENG);
  w.store.setWait(ENG, "again", 30);
  const newer = w.tell(ENG, "m-newer");
  await stopWaiting(w.ctx(), "p1");
  const text = (await w.resumeAll()).get(ENG);
  expect(count(text, "m-first")).toBe(0);
  expect(count(text, "m-newer")).toBe(1);
  expect(newer).toBeGreaterThan(first);
});

test("an Engineer and a verifier each get their own message and no other", async () => {
  const w = world();
  w.store.setWait(ENG, "a build", 30);
  w.store.setWait(VER, "a deploy", 30);
  w.tell(ENG, "for-engineer");
  w.tell(VER, "for-verifier");
  await stopWaiting(w.ctx(), "p1");
  const got = await w.resumeAll();
  expect(count(got.get(ENG), "for-engineer")).toBe(1);
  expect(count(got.get(ENG), "for-verifier")).toBe(0);
  expect(count(got.get(VER), "for-verifier")).toBe(1);
  expect(count(got.get(VER), "for-engineer")).toBe(0);
});
