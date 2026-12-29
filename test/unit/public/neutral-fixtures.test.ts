import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * The card keys that a fixture, an eval case or a doc may use. Each is made up: none is the
 * key of a real tracker team. A new fixture picks its key from this list or adds a made-up one
 * here. The list holds no value of the owner's own set-up.
 */
export const NEUTRAL_KEYS: readonly string[] = [
  "AGX",
  "FRX",
  "MOX",
  "SBY",
  "EXTEAM",
  "EVAL",
  "EVL",
  "FAKE",
  "OTH",
  "OLD",
  "CARD",
  "ZZZ",
  "XYZ",
  "DEMO",
  "AB",
  "ABC",
  "AQ",
  "ALPHA",
  "BETA",
  "GAMMA",
  "NOPE",
  "SYN",
  "RT",
  "PH",
  "EX",
  "NEW",
  "NAM",
  "LOW",
  "PIN",
  "CD",
  "STALE",
  "LIVE",
  "LINK",
  "LOCAL",
  "PROOF",
  "SECRET",
  "SENTINEL",
  "TEAM",
  "TOKEN",
  "USER",
  "HEADER",
  "HOME",
  "PROMPT",
];

/** Upper-case words that a number follows and that are not a card: a charset, a hash, a model. */
const NOT_A_CARD: readonly string[] = ["UTF", "SHA", "ISO", "GPT"];

/** Three-letter words in a path that a number follows and that are not a card. */
const NOT_A_CARD_IN_PATHS: readonly string[] = ["ask", "cap", "set"];

/** A card id in a text: capital letters, a dash and a number, with no letter or digit around it. */
const CARD_ID = /(?<![A-Za-z0-9])([A-Z]{2,8})-(\d+)(?![A-Za-z0-9])/g;

/** A card id in a path segment: three letters, a dash and a number, in any case. */
const PATH_CARD_ID = /(?<![A-Za-z0-9])([A-Za-z]{3})-(\d+)(?![A-Za-z0-9])/g;

const known = new Set([...NEUTRAL_KEYS, ...NOT_A_CARD]);

/** The keys of the card ids in `text` that are on no list, each once. */
export function foreignKeys(text: string): string[] {
  const keys = new Set<string>();
  for (const m of text.matchAll(CARD_ID)) {
    const key = m[1] ?? "";
    if (!known.has(key)) keys.add(key);
  }
  return [...keys];
}

/** The keys of the card ids in `path` that are on no list, each once. */
export function foreignPathKeys(path: string): string[] {
  const keys = new Set<string>();
  for (const m of path.matchAll(PATH_CARD_ID)) {
    const key = m[1] ?? "";
    if (!known.has(key.toUpperCase()) && !NOT_A_CARD_IN_PATHS.includes(key.toLowerCase()))
      keys.add(key);
  }
  return [...keys];
}

const SKIPPED_FOLDERS = new Set(["node_modules", ".git", ".devd"]);
const SCANNED_FOLDERS = ["test", "evals", "docs"];

/** Every file under `root`, as paths from `root`, but not the folders of a tool. */
function allFiles(root: string, dir = ""): string[] {
  const found: string[] = [];
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = dir === "" ? e.name : `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (!SKIPPED_FOLDERS.has(e.name)) found.push(...allFiles(root, rel));
    } else if (e.isFile()) found.push(rel);
  }
  return found.sort();
}

/** The card ids with a key on no list: `file: key` for a text, `path <file>: key` for a path. */
export function foreignIds(root: string): string[] {
  const found: string[] = [];
  for (const file of allFiles(root)) {
    for (const key of foreignPathKeys(file)) found.push(`path ${file}: ${key}`);
    if (!SCANNED_FOLDERS.some((d) => file.startsWith(`${d}/`))) continue;
    const full = join(root, file);
    if (statSync(full).size > 20_000_000) continue;
    const buf = readFileSync(full);
    if (buf.subarray(0, 8000).includes(0)) continue;
    for (const key of foreignKeys(buf.toString("utf8"))) found.push(`${file}: ${key}`);
  }
  return found;
}

/** A scratch tree with the given files, each holding the given text. */
function tree(files: Record<string, string>): string {
  const root = tempDir();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** Keys on no list. They are written as words, so that this file holds no card id of its own. */
const [Q, R, S] = ["QQQ", "RRR", "SSS"];

describe("neutral fixtures", () => {
  test("every card id of test/, evals/ and docs/, and of every path, has a key on the list", () => {
    expect(allFiles(REPO_ROOT).length).toBeGreaterThan(1000);
    expect(foreignIds(REPO_ROOT)).toEqual([]);
  });

  test("the list holds each key once, in capital letters", () => {
    expect(new Set(NEUTRAL_KEYS).size).toBe(NEUTRAL_KEYS.length);
    for (const key of NEUTRAL_KEYS) expect(key).toMatch(/^[A-Z]{2,8}$/);
  });

  test("a card id on the list is accepted, with a workspace before it or a line-break escape before it", () => {
    expect(foreignKeys("see MOX-12, ws_AGX-3 and EVAL-1\\nFRX-4 and UTF-8 and SHA-256")).toEqual(
      [],
    );
  });

  test("a planted file with a key outside the list fails the check", () => {
    const root = tree({
      "test/unit/a.test.ts": `expect(id).toBe("${Q}-12");\n`,
      "test/unit/b.test.ts": 'expect(id).toBe("MOX-12");\n',
      "evals/x/case.json": `{"card": "ws_${R}-7"}\n`,
      "docs/d.md": `Card ${S}-1 and FAKE-2.\n`,
    });
    expect(foreignIds(root)).toEqual([
      `docs/d.md: ${S}`,
      `evals/x/case.json: ${R}`,
      `test/unit/a.test.ts: ${Q}`,
    ]);
  });

  test("a planted path with a key outside the list fails the check", () => {
    const root = tree({
      [`test/fixtures/criteria/${Q}-334.before.md`]: "x\n",
      [`test/fixtures/review-prompts/code/${Q.toLowerCase()}-1979-f2/labels.json`]: "{}\n",
      [`scripts/${R}-5.ts`]: "x\n",
      "test/fixtures/criteria/MOX-334.before.md": "x\n",
      "test/fixtures/em-replay/ask-1001/case.json": "{}\n",
    });
    expect(foreignIds(root)).toEqual([
      `path scripts/${R}-5.ts: ${R}`,
      `path test/fixtures/criteria/${Q}-334.before.md: ${Q}`,
      `path test/fixtures/review-prompts/code/${Q.toLowerCase()}-1979-f2/labels.json: ${Q.toLowerCase()}`,
    ]);
  });

  test("a card id outside test/, evals/ and docs/ is checked in its path only", () => {
    const root = tree({ "src/a.ts": `const id = "${Q}-12";\n` });
    expect(foreignIds(root)).toEqual([]);
  });
});
