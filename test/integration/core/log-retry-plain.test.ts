import { expect, test } from "bun:test";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { exec } from "../../helpers/cli.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WRITER = resolve(import.meta.dir, "../../fixtures/log-writer.fixture.ts");

test("a process that writes the log compresses a plain rotated file that an earlier job left", async () => {
  const dir = tempDir();
  const plain = join(dir, "devd.log.1700000000000");
  const text = `${"left behind\n".repeat(500)}`;
  writeFileSync(plain, text);
  // Two hours without a write: the file is not one that a live compressor still reads.
  utimesSync(plain, 1_700_000_000, 1_700_000_000);
  const env = childEnv(dir);
  const write = await exec({
    cmd: process.execPath,
    args: [WRITER, join(dir, "devd.log"), "0", "1"],
    purpose: "write one log line",
    env,
    // hygiene-allow real-deadline: a hung child must fail the test, not hang the run.
    timeoutMs: 60_000,
  });
  expect(write.exitCode).toBe(0);
  // The compressor starts 5 s after the write and ends on its own; the shell does the waiting.
  await exec({
    cmd: tool("sh"),
    args: [
      "-c",
      // hygiene-allow real-deadline: the detached compressor runs 5 s after the write; the loop ends itself after 40 s.
      'n=0; while [ ! -e "$1" ] && [ "$n" -lt 40 ]; do sleep 1; n=$((n + 1)); done',
      "sh",
      `${plain}.gz`,
    ],
    purpose: "wait for the compressed file",
    env,
    // hygiene-allow real-deadline: the shell loop ends itself after 40 s.
    timeoutMs: 60_000,
  });
  expect(existsSync(`${plain}.gz`)).toBe(true);
  expect(gunzipSync(readFileSync(`${plain}.gz`)).toString()).toBe(text);
  expect(existsSync(plain)).toBe(false);
}, 120_000);
