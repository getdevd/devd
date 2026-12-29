import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { pollUntil, waitForFile } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Longest chain of waits in one test: one CLI run of 15 s, or one setup that times out at 1.5 s
// plus git fixtures: inside the 30 s file budget.
const RUN_MS = 15_000;
setDefaultTimeout(25_000);

const PASSING = `import { expect, test } from "bun:test";\ntest("ok", () => expect(1).toBe(1));\n`;
const CARD = `## Goal

The api answers.

## Acceptance criteria

C1 | kind: unit | repo: api | tools: bun | assert: The api tests pass.
   run: \`bun test\`
   pass: exit code 0
   tools: bun
   repo: api
`;

/** Runs `devd eval roadmap-replay` on one repo whose setup is `setup`. */
async function replay(setup: string[]) {
  const repo = await GitRepo.create({ "README.md": "base\n" });
  const base = await repo.git(["rev-parse", "HEAD"]);
  repo.write("ok.test.ts", PASSING);
  await repo.commitAll("landed");
  const landed = await repo.git(["rev-parse", "HEAD"]);
  const home = tempDir();
  const set = join(home, "evals", "roadmap-replay", "t");
  mkdirSync(join(set, "cases"), { recursive: true });
  writeFileSync(
    join(set, "cases", "setup.json"),
    JSON.stringify({
      version: 1,
      name: "setup",
      brief: "The api answers.",
      repos: [{ name: "api", clone: repo.dir, base, landed, setup }],
      reference: { run: "bun test", pass: "exit code 0", repo: "api" },
    }),
  );
  const bin = tempDir();
  writeFileSync(
    join(bin, "claude"),
    `#!/usr/bin/env bash\ncat >/dev/null\nmkdir -p ../roadmap-cards\ncat >../roadmap-cards/c.md <<'CARD'\n${CARD}CARD\n`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  const res = await exec({
    cmd: process.execPath,
    args: [
      join(REPO_ROOT, "src", "cli", "main.ts"),
      "eval",
      "roadmap-replay",
      "--set",
      "t",
      "--role-file",
      bin,
      "--home",
      home,
    ],
    purpose: "test: devd eval roadmap-replay",
    timeoutMs: RUN_MS,
    env: childEnv(home, { PATH: withPath(bin) }),
  });
  const files = readdirSync(join(set, "results"));
  const text = readFileSync(join(set, "results", files[0] ?? ""), "utf8");
  return { res, text, repo: repo.dir, base };
}

describe("a failed setup command of a roadmap replay", () => {
  test("names the command, its exit code and the last 20 lines of stderr", async () => {
    const script = "for i in $(seq 1 25); do echo err-line-$i >&2; done; exit 3";
    const { res, text } = await replay(["bash", "-c", script]);
    expect(res.exitCode).toBe(2);
    const error: string = JSON.parse(text).results[0].error;
    expect(error).toContain(`setup command failed: bash -c ${script}`);
    expect(error).toContain("exit 3");
    expect(error).toContain("err-line-25");
    expect(error).toContain("err-line-6\n");
    expect(error).not.toContain("err-line-5\n");
  });

  test("a setup that passes leaves the replay exit code as it was", async () => {
    const { res, text } = await replay(["true"]);
    expect(res.exitCode).toBe(0);
    expect(text).not.toContain("setup command failed");
  });

  test("names a setup that does not start", async () => {
    const { res, text } = await replay(["devd-no-such-setup-command", "--flag"]);
    expect(res.exitCode).toBe(2);
    const error: string = JSON.parse(text).results[0].error;
    expect(error).toContain("setup command failed: devd-no-such-setup-command --flag");
    expect(error).toContain("did not start");
  });

  test("names a setup that runs past its time limit", async () => {
    const repo = await GitRepo.create({ "README.md": "base\n" });
    const base = await repo.git(["rev-parse", "HEAD"]);
    const root = tempDir();
    const ready = join(root, "ready");
    const clock = new FakeClock(0);
    const mod = await import("../../../src/cli/eval-roadmap.ts");
    expect(mod.realPorts).toBeDefined();
    const ports = mod.realPorts(join(root, "none"), root, { clock }, () => 1500);
    const setup = ["bash", "-c", `touch ${ready}; exec tail -f /dev/null`];
    const repoCase = { name: "api", clone: repo.dir, base, landed: base, setup };
    const failed = ports.prepare(repoCase, base).catch((e: Error) => e.message);
    let done = false;
    const finished = failed.then((m) => {
      done = true;
      return m;
    });
    try {
      await waitForFile(ready, 10_000);
    } finally {
      // Move the clock past the limit again and again until the setup ends, so a timer
      // registered late is also reached and no child is left running.
      await pollUntil(() => {
        clock.advance(1500);
        return done;
      }, 10_000);
    }
    const error = await finished;
    expect(error).toContain("setup command failed: bash -c touch");
    expect(error).toContain("timed out");
  });
});
