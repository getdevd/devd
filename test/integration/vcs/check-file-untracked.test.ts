import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

let home = "";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await exec({
    cmd: "git",
    args,
    cwd,
    purpose: "check-file test",
    // hygiene-allow real-deadline: a real git child needs a real kill deadline; the call returns in milliseconds.
    timeoutMs: 3000,
    // No global or system Git config, so a user's excludes file cannot hide the check file.
    env: childEnv(home, {
      XDG_CONFIG_HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    }),
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function writeCheck(dir: string): void {
  mkdirSync(join(dir, ".devd"), { recursive: true });
  const body = JSON.stringify({ no_behaviour: "a docs change" });
  writeFileSync(join(dir, ".devd/check.json"), body);
  writeFileSync(join(dir, ".devd/check-mox-1.json"), body);
}

test("a clone of the candidate commit stays clean after the check file is written, and the guard sees it without the ignore rule", async () => {
  home = tempDir("check-untracked-home-");
  const head = (await git(REPO_ROOT, "rev-parse", "HEAD")).trim();
  const tmp = tempDir("check-untracked-");
  const clone = join(tmp, "clone");
  // --shared reads the objects in place: a copy of a large object store can pass the deadline.
  await git(tmp, "clone", "--quiet", "--shared", "--no-checkout", REPO_ROOT, clone);
  await git(clone, "checkout", "--quiet", head);
  const tracked = (await git(clone, "ls-files", ".devd")).split("\n");
  expect(
    tracked.filter((p) => p === ".devd/check.json" || /^\.devd\/check-mox-.*\.json$/.test(p)),
  ).toEqual([]);
  writeCheck(clone);
  expect(await git(clone, "status", "--porcelain")).toBe("");

  // Guard control: the same write in the same clone, with the ignore rule removed.
  const ignore = readFileSync(join(clone, ".gitignore"), "utf8")
    .split("\n")
    .filter((l) => !l.includes(".devd/check"))
    .join("\n");
  writeFileSync(join(clone, ".gitignore"), ignore);
  const status = await git(clone, "status", "--porcelain", "--untracked-files=all");
  expect(status).toContain("?? .devd/check.json");
  expect(status).toContain("?? .devd/check-mox-1.json");
}, 22_000);
