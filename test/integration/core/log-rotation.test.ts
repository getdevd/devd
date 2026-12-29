import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { JsonlFileLogger } from "../../../src/core/log.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CAP = 65536;
const WRITER = resolve(import.meta.dir, "../../fixtures/log-writer.fixture.ts");

function rotatedNames(dir: string): string[] {
  return readdirSync(dir)
    .filter((n) => /^devd\.log\.\d+(\.gz)?$/.test(n))
    .sort();
}

/** Every line of the live file and the rotated files, plain or gunzipped. */
function allLines(dir: string): string[] {
  const lines: string[] = [];
  for (const name of ["devd.log", ...rotatedNames(dir)]) {
    const raw = readFileSync(join(dir, name));
    const text = name.endsWith(".gz") ? gunzipSync(raw).toString() : raw.toString();
    lines.push(...text.split("\n").filter((l) => l !== ""));
  }
  return lines;
}

function line(i: number): { kind: "message"; level: "info"; text: string } {
  return { kind: "message", level: "info", text: `n=${i} ${"x".repeat(60)}` };
}

test("six processes appending at once lose no line and keep the live file near the cap", async () => {
  const dir = tempDir();
  const path = join(dir, "devd.log");
  const done = await Promise.all(
    Array.from({ length: 6 }, (_, w) =>
      exec({
        cmd: process.execPath,
        args: [WRITER, path, String(w), "400"],
        purpose: "write numbered log lines",
        env: childEnv(dir, { DEVD_LOG_MAX_BYTES: String(CAP) }),
        // hygiene-allow real-deadline: a hung child must fail the test, not hang the run.
        timeoutMs: 60_000,
      }),
    ),
  );
  for (const d of done) expect(d.exitCode).toBe(0);
  const lines = allLines(dir);
  const texts = lines.map(
    (l) => z.object({ text: z.string() }).parse(JSON.parse(l)).text.split(" ")[0],
  );
  const want = new Set<string>();
  for (let w = 0; w < 6; w++) for (let i = 0; i < 400; i++) want.add(`n=${w}-${i}`);
  expect(texts).toHaveLength(2400);
  expect(new Set(texts)).toEqual(want);
  // One line is about 110 bytes; six writers can each add one line between a size read and a write.
  expect(statSync(path).size).toBeLessThanOrEqual(CAP + 7 * 130);
  const rotated = rotatedNames(dir);
  expect(rotated.length).toBeGreaterThanOrEqual(2);
  expect(rotated.length).toBeLessThanOrEqual(4);
}, 120_000);

function withCap<T>(cap: number, fn: () => T): T {
  const prev = process.env.DEVD_LOG_MAX_BYTES;
  process.env.DEVD_LOG_MAX_BYTES = String(cap);
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.DEVD_LOG_MAX_BYTES;
    else process.env.DEVD_LOG_MAX_BYTES = prev;
  }
}

test("only 4 rotated files stay, the newest, and other files are untouched", () => {
  const dir = tempDir();
  const path = join(dir, "devd.log");
  writeFileSync(join(dir, "devd.log.old"), "keep");
  writeFileSync(join(dir, "other.log.5"), "keep");
  const seen = new Set<string>();
  withCap(CAP, () => {
    const logger = new JsonlFileLogger(path, new FakeClock(1));
    for (let i = 0; seen.size < 7 && i < 20_000; i++) {
      logger.log(line(i));
      for (const n of rotatedNames(dir)) seen.add(n.replace(/\.gz$/, ""));
    }
  });
  expect(seen.size).toBe(7);
  const stamp = (n: string): number => Number(n.split(".")[2]);
  const newest = [...seen].sort((a, b) => stamp(b) - stamp(a)).slice(0, 4);
  expect(rotatedNames(dir).map((n) => n.replace(/\.gz$/, ""))).toEqual(newest.sort());
  expect(readFileSync(join(dir, "devd.log.old"), "utf8")).toBe("keep");
  expect(readFileSync(join(dir, "other.log.5"), "utf8")).toBe("keep");
}, 30_000);

test("a stale lock is taken over and the line is written", () => {
  const dir = tempDir();
  const path = join(dir, "devd.log");
  writeFileSync(path, `${"y".repeat(2500)}\n`);
  const lock = `${path}.rotating`;
  mkdirSync(lock);
  const old = statSync(lock).mtimeMs / 1000 - 20 * 60;
  utimesSync(lock, old, old);
  withCap(2000, () => new JsonlFileLogger(path, new FakeClock(1)).log(line(1)));
  expect(rotatedNames(dir)).toHaveLength(1);
  expect(readFileSync(path, "utf8")).toContain("n=1 ");
  expect(existsSync(lock)).toBe(false);
});

test("a fresh lock lets the line through and no rotation happens", () => {
  const dir = tempDir();
  const path = join(dir, "devd.log");
  writeFileSync(path, `${"y".repeat(2500)}\n`);
  const lock = `${path}.rotating`;
  mkdirSync(lock);
  withCap(2000, () => new JsonlFileLogger(path, new FakeClock(1)).log(line(1)));
  expect(rotatedNames(dir)).toHaveLength(0);
  expect(readFileSync(path, "utf8")).toContain("n=1 ");
  expect(existsSync(lock)).toBe(true);
});
