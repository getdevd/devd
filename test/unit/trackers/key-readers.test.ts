import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * A structural check of the direct forms of a tracker key read. `src/trackers/key.ts` is the
 * one reader; no other source file may read the poll env file or `linear.key_file`, or index
 * an env map with an `api_key_env` value. It does not catch an aliased read
 * (`const f = c.api_key_env; env[f]`): the worker canary test catches that at run time.
 */
const ROOT = join(import.meta.dir, "..", "..", "..");
const READER = "src/trackers/key.ts";

const FORMS: readonly [string, RegExp][] = [
  // `[^)]` also matches a line break, so a call split over lines is found.
  ["a read of the poll env file", /read[A-Za-z]*\([^)]*(poll\.env|pollEnvPath)/g],
  ["a read of linear.key_file", /read[A-Za-z]*\([^)]*key_file/g],
  ["an env lookup by api_key_env", /\[[^\]]*\.api_key_env\s*\]/g],
];

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sources(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

/** Each direct key read in `text`, as `line: form`. */
function readsIn(text: string): string[] {
  const found: string[] = [];
  for (const [form, re] of FORMS)
    for (const m of text.matchAll(re))
      found.push(`${text.slice(0, m.index).split("\n").length}: ${form}`);
  return found;
}

/** Each direct key read outside the reader, as `file:line: form`. */
function directKeyReads(root: string): string[] {
  const found: string[] = [];
  for (const file of sources(join(root, "src"))) {
    const rel = relative(root, file);
    if (rel === READER) continue;
    for (const hit of readsIn(readFileSync(file, "utf8"))) found.push(`${rel}:${hit}`);
  }
  return found;
}

test("only the key reader reads a tracker key directly", () => {
  expect(directKeyReads(ROOT)).toEqual([]);
});

test("each direct form is found, also over several lines", () => {
  const lines = [
    'readFileSync(join(home, "poll.env"), "utf8")',
    'readFileSync(\n  join(home, "poll.env"),\n  "utf8",\n)',
    "readFile(pollEnvPath(home))",
    "readFileSync(config.linear?.key_file)",
    "readFileSync(\n  config.linear?.key_file,\n)",
    "const k = env[connection.api_key_env];",
    "const k = env[\n  connection.api_key_env\n];",
  ];
  for (const line of lines) expect(readsIn(line)).not.toEqual([]);
});
