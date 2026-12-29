import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { RepoConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import type { Ctx } from "../../../src/verify/verify.ts";
import { exec } from "../../helpers/cli.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STEP_MS = 2_000;
// Longest chain: 8 setup git calls + 7 git calls in the verdict + 1 fix command (the base run
// stops the verdict) = 16 calls at 2 s = 32 s, plus 3 s of setup and 5 s of cleanup = 40 s.
const TEST_MS = 44_000;

const REPORT =
  '<testsuites><testsuite name="s"><testcase name="fixed"><failure message="expect(a).toBe(b)"/></testcase>' +
  '<testcase name="crashes"><error message="boom"/></testcase></testsuite></testsuites>';

test(
  "a base run with an unrelated crash names it and saves the report for the tree",
  async () => {
    const { fixVerdict } = await import("../../../src/verify/verify.ts");
    expect(fixVerdict).toBeDefined();
    const root = tempDir("base-failure-report-");
    const g = async (...args: string[]) => {
      const out = await exec({
        cmd: "git",
        args: ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
        cwd: root,
        timeoutMs: STEP_MS,
        purpose: "base failure report git",
      });
      expect(out.exitCode).toBe(0);
      return out.stdout.trim();
    };
    await g("init", "-q");
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, "tests/t.test.ts"), "x\n");
    writeFileSync(join(root, "report.xml"), REPORT);
    await g("add", ".");
    await g("commit", "-q", "-m", "base");
    const base = await g("rev-parse", "HEAD");
    writeFileSync(join(root, "head.txt"), "head\n");
    await g("add", ".");
    await g("commit", "-q", "-m", "head");
    const head = await g("rev-parse", "HEAD");
    const clock = new SupervisedClock(1_000);
    const store = Store.open(join(root, "devd.db"), clock);
    if (!store.ok) throw new Error(store.error.kind);
    const ctx: Ctx = {
      deps: {
        clock,
        logger: new MemoryLogger(clock),
        env: {},
        store: store.value,
        lockDir: root,
        notice: () => {},
        gitTimeoutMs: STEP_MS,
      },
      root,
      config: RepoConfig.parse({
        lint: ["true"],
        test: ["true"],
        test_report: ".devd/junit.xml",
        command_timeout_ms: STEP_MS,
      }),
    };
    const v = await fixVerdict(
      ctx,
      { base, head, tree: "treeA" },
      {
        command: ["sh", "-c", "mkdir -p .devd && cp report.xml .devd/junit.xml"],
        test_files: ["tests/t.test.ts"],
      },
    );
    if (v.error?.kind !== "no-proof") throw new Error("expected no-proof");
    const file = join(root, ".devd", "base-stage-report-treeA-1.txt");
    expect(v.error.detail).toContain("unrelated base failures:\n  s > crashes");
    expect(v.error.detail).toContain(`stage report: ${file}\n`);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("error\ts > crashes");
  },
  TEST_MS,
);
