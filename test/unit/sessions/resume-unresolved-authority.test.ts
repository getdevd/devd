import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import {
  type LifecycleDeps,
  resumeSession,
  resumeSessionLocked,
} from "../../../src/sessions/lifecycle.ts";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { sendWorld } from "../../helpers/send.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

class Capture extends StubRunner {
  sent: string[] = [];
  override async resume(s: SessionRef, spec?: SessionSpec) {
    this.sent.push(spec?.firstMessage ?? "");
    return super.resume(s);
  }
}

const UNRESOLVED = "Authority for these pending instructions is unresolved";
const ID = "00000000-0000-4000-8000-0000000000b1";

function rig() {
  const { store, send } = sendWorld();
  const clock = new FakeClock(1_800_000_000_000);
  const runner = new Capture();
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: clock.now(),
  });
  store.recordSessionExit(ID, null);
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: {},
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  const resume = (message?: string) => resumeSession({ session: ID, message, env: {} }, deps);
  const pend = () => send("ask", "em", "eng:A-1");
  const auto = () =>
    resumeSessionLocked({ session: ID, message: undefined, env: {}, exact: true }, deps);
  return { resume, pend, auto, runner };
}

const reason = (res: Awaited<ReturnType<typeof resumeSession>>): string =>
  !res.ok && res.error.kind === "refused" ? res.error.reason : "";

test("a manual resume with one pending instruction and no continuation is refused", async () => {
  const r = rig();
  const id = r.pend();
  const res = await r.resume();
  expect(res.ok).toBe(false);
  expect(reason(res)).toContain(String(id));
});

test("the refusal names every pending id", async () => {
  const r = rig();
  const a = r.pend();
  const b = r.pend();
  const text = reason(await r.resume());
  expect(text).toContain(String(a));
  expect(text).toContain(String(b));
});

test("a valid explicit continuation is accepted with pending instructions", async () => {
  const r = rig();
  r.pend();
  expect((await r.resume("go on")).ok).toBe(true);
  const sent = r.runner.sent.join("\n");
  expect(sent).toContain("Current resume instruction (verified caller owner): go on");
  expect(sent).not.toContain(UNRESOLVED);
});

test("a manual resume with no pending instruction is accepted", async () => {
  const r = rig();
  expect((await r.resume()).ok).toBe(true);
});

test("an automatic resume with pending instructions is accepted", async () => {
  const r = rig();
  r.pend();
  expect((await r.auto()).ok).toBe(true);
  expect(r.runner.sent.length).toBe(1);
  expect(r.runner.sent.join("\n")).not.toContain(UNRESOLVED);
});
