import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("the rendered arguments reach a real process as they are and no extra command runs", async () => {
  const mod = await import("../../../src/verify/targeted.ts").catch(() => null);
  expect(mod?.renderTargetedCmd).toBeDefined();
  const dir = tempDir();
  const marker = join(dir, "pwned");
  const recorder = join(dir, "record.js");
  writeFileSync(recorder, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
  const paths = [`a; touch ${marker}`, `$(touch ${marker})`, `\`touch ${marker}\``, "n\nl", "a b"];
  const res = mod?.renderTargetedCmd(`${process.execPath} ${recorder} {files}`, paths);
  expect(res?.ok).toBe(true);
  if (!res?.ok) return;
  const [cmd, ...args] = res.value;
  const out = await exec({
    cmd: cmd ?? "",
    args,
    purpose: "targeted-cmd test",
    env: childEnv(dir),
    cwd: dir,
    // hygiene-allow real-deadline: a kill limit for a recorder that ends at once.
    timeoutMs: 10_000,
  });
  expect(out.exitCode).toBe(0);
  expect(JSON.parse(out.stdout)).toEqual(paths);
  expect(existsSync(marker)).toBe(false);
});
