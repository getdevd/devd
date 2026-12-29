import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function realRun(argv: string[], opts?: { cwd?: string; timeout_s?: number }) {
  const o = await exec({
    cmd: argv[0] ?? "",
    args: argv.slice(1),
    purpose: "fixture reset test",
    // hygiene-allow real-deadline: kill limit for a git child that ends at once.
    timeoutMs: (opts?.timeout_s ?? 5) * 1000,
    ...(opts?.cwd === undefined ? {} : { cwd: opts.cwd }),
    env: childEnv(opts?.cwd ?? "/nonexistent/devd-test-home"),
  });
  return {
    exit: o.exitCode ?? -1,
    stdout: o.stdout,
    stderr: o.stderr,
    timed_out: o.timedOut,
    seconds: o.durationMs / 1000,
  };
}

describe("e2e fixture", () => {
  test("reset restores the pinned commit and removes untracked files in a real checkout", async () => {
    const d = tempDir("fx-");
    const git = (...a: string[]) =>
      realRun(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: d });
    await git("init", "-q");
    await Bun.write(join(d, "f"), "one");
    await git("add", ".");
    await git("commit", "-qm", "one");
    const sha = (await git("rev-parse", "HEAD")).stdout.trim();
    await Bun.write(join(d, "f"), "two");
    await Bun.write(join(d, "junk"), "x");
    const m = { repo: "x/y", tag: "t", sha, install: ["true"], test: ["true"], limit_s: 5 };
    const mod = await import("../../../scripts/e2e/fixture.ts").catch(() => null);
    expect(mod?.reset).toBeDefined();
    await mod?.reset(m, d, realRun);
    expect(readFileSync(join(d, "f"), "utf8")).toBe("one");
    expect((await git("status", "--porcelain")).stdout).toBe("");
    expect(await Bun.file(join(d, "junk")).exists()).toBe(false);
  });
});
