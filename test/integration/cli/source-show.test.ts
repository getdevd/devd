import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await exec({
    cmd: "git",
    args: ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
    cwd,
    env: childEnv(cwd),
    purpose: "test: git",
    // hygiene-allow real-deadline: a real git child; the file budget covers its longest chain.
    timeoutMs: 3_000,
  });
  if (r.exitCode !== 0) throw new Error(r.stderr);
  return r.stdout;
}

async function world() {
  const root = tempDir();
  const remote = join(root, "remote");
  const seed = join(root, "seed");
  const clone = join(root, "clone");
  const home = join(root, "home");
  await git(root, "init", "-q", "--bare", "-b", "main", remote);
  await git(root, "clone", "-q", remote, seed);
  writeFileSync(join(seed, "a.txt"), "old\n");
  writeFileSync(join(seed, "clean.txt"), "clean\n");
  writeFileSync(join(seed, "a[1].txt"), "bracket\n");
  symlinkSync("a.txt", join(seed, "link"));
  await git(seed, "add", ".");
  await git(seed, "commit", "-qm", "one");
  await git(seed, "push", "-q", "origin", "HEAD:main");
  await git(root, "clone", "-q", remote, clone);
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ projects: { p: { repo: clone } } }),
  );
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: realClock,
      env: { HOME: home },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  return { seed, clone, cli };
}

describe("devd source show", () => {
  test("prints the fetched default-branch content, not the stale copy", async () => {
    const w = await world();
    writeFileSync(join(w.seed, "a.txt"), "new\n");
    await git(w.seed, "commit", "-qam", "two");
    await git(w.seed, "push", "-q", "origin", "HEAD:main");
    expect(readFileSync(join(w.clone, "a.txt"), "utf8")).toBe("old\n");
    const r = await w.cli(["source", "show", "a.txt", "--project", "p"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("new\n");
  });

  test("refuses a bad, untracked, directory or symlink path and prints no content", async () => {
    const w = await world();
    for (const p of ["../x", "a/../a.txt", "/etc/passwd", "nope.txt", ".", "link", "-a"]) {
      const r = await w.cli(["source", "show", p, "--project", "p"]);
      expect(r.code).not.toBe(0);
      expect(r.out).toBe("");
      expect(r.err).toContain("devd source: ");
    }
  });

  test("leaves tracked files and the index as they were", async () => {
    const w = await world();
    writeFileSync(join(w.seed, "a.txt"), "new\n");
    writeFileSync(join(w.seed, "clean.txt"), "changed\n");
    await git(w.seed, "commit", "-qam", "two");
    await git(w.seed, "push", "-q", "origin", "HEAD:main");
    writeFileSync(join(w.clone, "a.txt"), "dirty\n");
    const before = [
      await git(w.clone, "ls-files", "-s"),
      readFileSync(join(w.clone, "a.txt"), "utf8"),
      readFileSync(join(w.clone, "clean.txt"), "utf8"),
    ];
    const r = await w.cli(["source", "show", "clean.txt", "--project", "p"]);
    expect(r.out).toBe("changed\n");
    const after = [
      await git(w.clone, "ls-files", "-s"),
      readFileSync(join(w.clone, "a.txt"), "utf8"),
      readFileSync(join(w.clone, "clean.txt"), "utf8"),
    ];
    expect(after).toEqual(before);
  });

  test("reads a tracked file whose name holds pathspec characters", async () => {
    const w = await world();
    const r = await w.cli(["source", "show", "a[1].txt", "--project", "p"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("bracket\n");
  });
});
