/** A stopped Engineer that a message resumes learns of a failed live check in the same resume. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;
const ID = "00000000-0000-4000-8000-0000000000e2";
const SHA = "a".repeat(40);
const MESSAGE = "the TL says: keep the file list";
const ORDER = "run devd verify, devd review and devd ship again";

type Case = {
  readonly verdict?: "PASS" | "FAIL";
  readonly failed?: readonly number[];
  readonly sentBack?: boolean;
  readonly reopened?: boolean;
  /** The reopen is recorded in the same millisecond as the verdict, not later. */
  readonly reopenedAtVerdict?: boolean;
  readonly waived?: readonly number[];
};

async function resumeText(c: Case): Promise<{ text: string; resumes: number }> {
  const clock = new FakeClock(NOW - 3 * HOUR);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "r",
    state_name: "In Progress",
    url: "",
    refreshed_at: NOW - 3 * HOUR,
  });
  store.recordLanding(CardId.parse("A-1"), SHA);
  clock.advance(HOUR);
  if (c.verdict !== undefined) {
    const failed = c.failed ?? [1];
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: SHA,
        verdict: c.verdict,
        criteria: JSON.stringify(
          [1, 2].map((n) => ({
            n,
            verdict: c.verdict === "FAIL" && failed.includes(n) ? "FAIL" : "PASS",
            evidence: `evidence of ${n}`,
          })),
        ),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
  }
  if (c.reopenedAtVerdict === true) store.appendEvent("verify.reopened", { card: "A-1" });
  clock.advance(HOUR);
  for (const n of c.waived ?? [])
    store.appendEvent("pmv.waived", { card: "A-1", commit: SHA, criterion: n, reason: "ok" });
  if (c.sentBack === true) store.appendEvent("verify.sent-back", { card: "A-1", commit: SHA });
  if (c.reopened === true) store.appendEvent("verify.reopened", { card: "A-1" });
  clock.advance(HOUR);
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: tempDir(),
    status: "gone",
    started_at: NOW - 5 * HOUR,
  });
  store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: ID,
    text: MESSAGE,
  });
  const texts: string[] = [];
  class Runner extends StubRunner {
    override async resume(ref: SessionRef, spec?: SessionSpec) {
      texts.push(JSON.stringify(spec ?? {}));
      return super.resume(ref);
    }
  }
  const runner = new Runner();
  runner.activity = async () => ok({ quiet_s: 600, tool_running: false });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    ensure: async () => ok(undefined),
    typeInto: async () => null,
  };
  await recoverSessionsLocked(deps, {}, null, () => true, new Set(), false);
  return { text: texts.join("\n"), resumes: runner.resumes.length };
}

test("a FAIL not sent back leads the resume text, before the message", async () => {
  const r = await resumeText({ verdict: "FAIL" });
  const body = r.text;
  expect(r.resumes).toBe(1);
  const evidence = body.indexOf("criterion 1: evidence of 1");
  const order = body.indexOf(ORDER);
  const message = body.indexOf(MESSAGE);
  expect(evidence).toBeGreaterThan(-1);
  expect(order).toBeGreaterThan(evidence);
  expect(message).toBeGreaterThan(order);
});

test("a waived criterion is left out and the other stays", async () => {
  const r = await resumeText({ verdict: "FAIL", failed: [1, 2], waived: [2] });
  expect(r.resumes).toBe(1);
  expect(r.text).toContain("criterion 1: evidence of 1");
  expect(r.text).not.toContain("evidence of 2");
  expect(r.text).toContain(ORDER);
});

test("a reopen from the same millisecond as the verdict does not hide it", async () => {
  const r = await resumeText({ verdict: "FAIL", reopenedAtVerdict: true });
  expect(r.resumes).toBe(1);
  expect(r.text).toContain("criterion 1: evidence of 1");
  expect(r.text).toContain(ORDER);
});

const quiet: [string, Case][] = [
  ["PASS", { verdict: "PASS" }],
  ["a FAIL that was sent back", { verdict: "FAIL", sentBack: true }],
  ["a FAIL older than a reopen", { verdict: "FAIL", reopened: true }],
  ["a FAIL whose criteria are all waived", { verdict: "FAIL", waived: [1] }],
  ["no verdict", {}],
];
for (const [name, c] of quiet)
  test(`no failed criterion in the resume text for ${name}`, async () => {
    const r = await resumeText(c);
    expect(r.resumes).toBe(1);
    expect(r.text).toContain(MESSAGE);
    expect(r.text).not.toContain("evidence of");
    expect(r.text).not.toContain(ORDER);
  });
