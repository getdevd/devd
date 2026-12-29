import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The longest wait of one test: the 10 processes run at once, each with a 20 s deadline
// (its own lock wait is at most 10 s), plus the file's fixed setup. The sum is 25 s.
const CHILD_MS = 20_000;
setDefaultTimeout(30_000);

test("10 adds started at once lose nothing", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  const texts = Array.from({ length: 10 }, (_, i) => `Decision number ${i}.`);
  const results = await Promise.all(
    texts.map((text) =>
      exec({
        cmd: process.execPath,
        args: [join(REPO_ROOT, "src", "cli", "main.ts"), "decision", "add", text],
        purpose: "devd decision add in a test",
        timeoutMs: CHILD_MS,
        env: childEnv(home, {
          DEVD_ROLE: "em",
          DEVD_SESSION_SECRET: "test-secret",
          DEVD_SESSION_ID: "s1",
        }),
      }),
    ),
  );
  expect(results.map((r) => r.exitCode)).toEqual(texts.map(() => 0));
  const lines = readFileSync(join(home, ".devd", "decisions.md"), "utf8")
    .trimEnd()
    .split("\n");
  expect(lines).toHaveLength(10);
  const ids = lines.map((l) => /\(decision (d-[0-9a-f]{8}),/.exec(l)?.[1]);
  expect(new Set(ids).size).toBe(10);
  expect(lines.map((l) => l.replace(/ \(decision .*$/, "")).sort()).toEqual(
    texts.map((x) => `- ${x}`).sort(),
  );
});
