import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import { legacyStore } from "../../helpers/legacy-spec-store.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000c1";
const BASE = "## Goal\n\nDo the thing.\n\n## Criteria\n\n1. [unit] It works.";

function rig(text: string, drafts: string[]) {
  const store = legacyStore(text, drafts);
  const clock = new FakeClock(1_800_000_000_000);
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
  const resume = () => resumeSession({ session: ID, message: "go", env: {} }, deps);
  return Object.assign(resume, { store, resume });
}

// A resume starts no work, so changed text no longer refuses it; the spawn gate holds that rule.
test("a draft that is the card text plus a final newline is accepted", async () => {
  expect((await rig(BASE, [`${BASE}\n`])()).ok).toBe(true);
});

test("a draft that differs only in blank lines around headings is accepted", async () => {
  const draft = "## Goal\nDo the thing.\n\n\n## Criteria\n1. [unit] It works.\n";
  expect((await rig(BASE, [draft])()).ok).toBe(true);
});

test("a card text that changed in a word still resumes", async () => {
  const res = await rig(BASE.replace("thing", "other"), [BASE])();
  expect(res.ok).toBe(true);
});

test("an earlier PASS of other text does not hold a resume", async () => {
  const res = await rig(BASE, [BASE, `${BASE}\nMore words.`])();
  expect(res.ok).toBe(true);
});

test("a fence longer than the closing line stays open and keeps its blank lines", async () => {
  const text = "````\n```\n# h\n\ncode\n````";
  const res = await rig(text, [text.replace("\n\ncode", "\ncode")])();
  expect(res.ok).toBe(true);
});

test("a changed indent on the first line still resumes", async () => {
  const res = await rig(`  ${BASE}`, [BASE])();
  expect(res.ok).toBe(true);
});

test("blank lines in a code fence next to a heading-like line are kept and still resume", async () => {
  const fence = "```\n# not a heading\n\ncode\n```";
  const res = await rig(fence, [fence.replace("\n\ncode", "\ncode")])();
  expect(res.ok).toBe(true);
});

test("an indented heading with changed blank lines is accepted", async () => {
  const res = await rig("  ## Goal\n\nText.", ["  ## Goal\nText."])();
  expect(res.ok).toBe(true);
});

test("trailing blank lines inside an unclosed fence are kept and still resume", async () => {
  const res = await rig("```\ncode\n\n", ["```\ncode"])();
  expect(res.ok).toBe(true);
});

test("a final newline inside an unclosed fence is accepted", async () => {
  expect((await rig("```\ncode", ["```\ncode\n"])()).ok).toBe(true);
});

test("blank lines around an empty heading are formatting", async () => {
  expect((await rig("#\n\nText.", ["#\nText."])()).ok).toBe(true);
});
