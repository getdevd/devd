import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import {
  type LifecycleDeps,
  resumeSession,
  resumeSessionLocked,
} from "../../../src/sessions/lifecycle.ts";
import { legacyStore } from "../../helpers/legacy-spec-store.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000a1";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function rig(legacy?: Store) {
  const clock = new FakeClock(10_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = legacy ?? opened.value;
  const runner = new StubRunner();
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
  const text = (description: string) =>
    store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "one",
      title: "T",
      description,
      saved_at: clock.now(),
    });
  let round = 0;
  const review = (verdict: "PASS" | "FAIL", draft: string) => {
    store.addSpecReview({
      card_id: "A-1",
      round: ++round,
      verdict,
      reply: "r",
      draft_sha256: sha(draft),
      draft,
    });
    seedSpecState(store, "A-1", verdict, draft);
  };
  const manual = () => resumeSession({ session: ID, message: undefined, env: {} }, deps);
  const auto = () =>
    resumeSessionLocked({ session: ID, message: undefined, env: {}, exact: true }, deps);
  return { runner, text, review, manual, auto };
}

test("a manual resume of text edited after its last PASS is admitted", async () => {
  const r = rig();
  r.review("PASS", "old text");
  r.text("edited text");
  expect((await r.manual()).ok).toBe(true);
  expect(r.runner.resumes).toHaveLength(1);
});

test("a resume is admitted after a FAIL, with no review and on the automatic path", async () => {
  const failed = rig();
  failed.review("PASS", "old text");
  failed.text("edited text");
  failed.review("FAIL", "edited text");
  expect((await failed.manual()).ok).toBe(true);
  const none = rig();
  none.text("any text");
  expect((await none.manual()).ok).toBe(true);
  const edited = rig();
  edited.review("PASS", "old text");
  edited.text("edited text");
  expect((await edited.auto()).ok).toBe(true);
  expect(edited.runner.resumes).toHaveLength(1);
});

test("the migration counts Linear bracket escapes and trailing blank lines as no change", async () => {
  const r = rig(
    legacyStore("1. \\[unit\\] a check\n2. \\[pre-merge\\] gate", [
      "1. [unit] a check\n2. [pre-merge] gate\n\n\n",
    ]),
  );
  expect((await r.manual()).ok).toBe(true);
});

test("the migration counts trailing CRLF blank lines as no change", async () => {
  const r = rig(legacyStore("1. \\[unit\\] a check", ["1. [unit] a check\r\n\r\n\r\n"]));
  expect((await r.manual()).ok).toBe(true);
});
