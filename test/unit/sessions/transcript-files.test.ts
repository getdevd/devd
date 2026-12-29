import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type * as Transcript from "../../../src/sessions/claude/transcript.ts";
import { tempDir } from "../../helpers/tmp.ts";
import {
  COUNTED,
  ENTRY_SUM,
  EXTRA,
  EXTRA_REVERSED,
  MAIN_ONLY,
  MAIN_TEXT,
  writeFixture,
} from "../../helpers/transcript-fixture.ts";

/** The module is loaded inside the test, so a base without the new functions fails by assertion. */
async function load(): Promise<typeof Transcript> {
  const mod: typeof Transcript = await import("../../../src/sessions/claude/transcript.ts");
  expect(mod.sessionFiles).toBeDefined();
  expect(mod.readSessionTranscript).toBeDefined();
  expect(mod.auditTranscript).toBeDefined();
  expect(mod.listJsonl).toBeDefined();
  return mod;
}

const SESSION = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";

function setup() {
  const projects = tempDir("devd-transcript-files-");
  const main = writeFixture(projects, SESSION);
  const dir = join(projects, "proj", SESSION);
  return { projects, main, dir };
}

describe("a session's transcript files", () => {
  test("the extra files follow the main file in byte order, whatever order the enumerator returns", async () => {
    const { sessionFiles } = await load();
    const t = setup();
    expect(sessionFiles(t.main, () => EXTRA_REVERSED)).toEqual([
      t.main,
      join(t.dir, "a/b/c/x.jsonl"),
      join(t.dir, "a/y.jsonl"),
      join(t.dir, "z.jsonl"),
    ]);
  });

  test("the real directory read finds the files three directories deep", async () => {
    const { sessionFiles } = await load();
    const t = setup();
    const files = sessionFiles(t.main);
    expect(files).toEqual([
      t.main,
      join(t.dir, "a/b/c/x.jsonl"),
      join(t.dir, "a/y.jsonl"),
      join(t.dir, "z.jsonl"),
    ]);
    expect(sessionFiles(join(t.projects, "proj", "other.jsonl"))).toEqual([
      join(t.projects, "proj", "other.jsonl"),
    ]);
  });

  test("counts every distinct message id once across all files, the last entry in file order winning", async () => {
    const { readSessionTranscript, transcriptUsage } = await load();
    const t = setup();
    const files = readSessionTranscript(t.projects, SESSION, () => EXTRA_REVERSED);
    if (files === null) throw new Error("no transcript");
    expect(transcriptUsage(files)).toEqual({
      input_tokens: 83,
      cache_read_tokens: 830,
      cache_creation_tokens: 8300,
      output_tokens: 83000,
    });
  });

  test("the audit shows the overcount of a plain sum, and what the old rule left out", async () => {
    const { readSessionTranscript, auditTranscript } = await load();
    const t = setup();
    const files = readSessionTranscript(t.projects, SESSION, () => EXTRA_REVERSED);
    if (files === null) throw new Error("no transcript");
    const audit = auditTranscript(files);
    expect(audit).toMatchObject({
      lines: 16,
      torn_lines: 1,
      assistant_entries: 15,
      messages: 10,
      unnamed_entries: 2,
      sidechain_entries: 2,
      duplicate_ids_with_different_usage: 2,
      counted: COUNTED,
      main_only: MAIN_ONLY,
      sidechain_and_subagent: EXTRA,
      entry_sum: ENTRY_SUM,
    });
    expect(audit.entry_sum.total).toBeGreaterThan(audit.counted.total);
    expect(audit.files).toEqual([
      { path: t.main, messages: 6 },
      { path: join(t.dir, "a/b/c/x.jsonl"), messages: 2 },
      { path: join(t.dir, "a/y.jsonl"), messages: 1 },
      { path: join(t.dir, "z.jsonl"), messages: 3 },
    ]);
    // What the count returned before extra files and sidechains were read.
    expect(auditTranscript([{ path: t.main, text: MAIN_TEXT }]).main_only).toEqual(MAIN_ONLY);
  });

  test("a directory that cannot be read is an error; one that vanished is empty", async () => {
    const { listJsonl } = await load();
    const t = setup();
    const failing = (code: string) => (path: string) => {
      if (!path.endsWith(`${SESSION}/a`)) return readdirSync(path, { withFileTypes: true });
      throw Object.assign(new Error(`${code}: ${path}`), { code });
    };
    expect(() => listJsonl(t.dir, failing("EACCES"))).toThrow(/EACCES/);
    expect(listJsonl(t.dir, failing("ENOENT")).sort()).toEqual(["z.jsonl"]);
  });
});
