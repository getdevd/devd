import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CHILD_MS = 15_000;
const GIT_MS = 5_000;
let bun = "";

beforeAll(async () => {
  bun = process.execPath;
});

async function git(cwd: string, ...args: string[]) {
  const r = await exec({
    cmd: "git",
    args,
    cwd,
    purpose: "test: git fixture",
    timeoutMs: GIT_MS,
    env: childEnv(cwd, {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    }),
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

/** Runs the real `review spec` entry against a real repo with a disposable origin. */
async function review(section: string) {
  const root = tempDir();
  const origin = join(root, "origin");
  const clone = join(root, "clone");
  const home = join(root, "home");
  mkdirSync(join(origin, "src"), { recursive: true });
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(origin, "src", "a.ts"), "timed budgeted em\n");
  await git(origin, "init", "-q", "-b", "main");
  await git(origin, "add", ".");
  await git(origin, "commit", "-q", "-m", "first");
  await git(root, "clone", "-q", origin, clone);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: { p: { repo: clone } } }),
  );
  // The child sees git and sh only. The machine's own PATH can hold the real reviewer tools
  // (`claude`, `codex`), and a card that passes the origin check would call a real model.
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const name of ["git", "sh"]) symlinkSync(tool(name), join(bin, name));
  const draft = join(root, "spec.md");
  writeFileSync(
    draft,
    `# card\n\n## Where the code is\n\n${section}\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n`,
  );
  // No reviewer tool is on PATH: a card that passes the origin check stops later, at the model.
  const res = await exec({
    cmd: bun,
    args: [
      join(REPO_ROOT, "src/cli/main.ts"),
      "review",
      "spec",
      draft,
      "--card",
      "C-1",
      "--project",
      "p",
    ],
    cwd: clone,
    purpose: "test: devd review spec entry",
    timeoutMs: CHILD_MS,
    env: childEnv(home, { PATH: bin }),
  });
  return { code: res.exitCode, text: `${res.stdout}\n${res.stderr}` };
}

test(
  "plain backticked words give no missing-file finding",
  async () => {
    const r = await review("`src/a.ts` is `timed`, `budgeted` and `em`.");
    console.log("exit status (plain words):", r.code);
    expect(r.text).toContain("origin check: p");
    expect(r.text).not.toContain("is not in the origin");
    expect(r.text).not.toContain("card-mismatch");
  },
  CHILD_MS + 20_000,
);

test(
  "a generated absent path is refused by name",
  async () => {
    const absent = `src/absent-${crypto.randomUUID().slice(0, 8)}.ts`;
    const r = await review(`\`src/a.ts\` and \`${absent}\` hold it.`);
    console.log("exit status (absent path):", r.code);
    expect(r.code).not.toBe(0);
    expect(r.text).toContain(absent);
    expect(r.text).toContain("is not in the origin");
  },
  CHILD_MS + 20_000,
);
