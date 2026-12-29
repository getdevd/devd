import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const card = `Repo: api

## Goal

One goal.

## Acceptance criteria

C1 | kind: unit | run: \`test -e feature.txt\` | assert: A check that fails on the base.
   run: \`test -e feature.txt\`
   pass: exit code 0
   tools: bash
C2 | kind: unit | run: \`test -e base.txt\` | assert: A check that passes on the base.
   run: \`test -e base.txt\`
   pass: exit code 0
   tools: bash
C3 | kind: post-deploy | actor: verifier | host: local | run: \`test -e base.txt\` | output: ~/proof/x.txt | assert: A post-deploy check is not run, even with host: local.
   host: local
   output: ~/proof/x.txt
   run: \`test -e base.txt\`
   pass: exit code 0
   tools: bash
C4 | kind: pre-merge | run: \`FOO=1 test -e base.txt\` | assert: A check that starts with an environment assignment and passes on the base.
   run: \`FOO=1 test -e base.txt\`
   pass: exit code 0
   tools: bash
`;

/** The unit tier starts no process: `[VAR=x] test -e <file>` is read as a file test in `dir`. */
const ran: string[] = [];
const fakeExec = async (dir: string, command: string) => {
  ran.push(command);
  const script = /^bash (\S+)$/.exec(command);
  if (script?.[1] !== undefined) return existsSync(script[1]) ? 0 : 1;
  const m = /^(?:\w+=\S+ )?test -e (\S+)$/.exec(command);
  return m?.[1] !== undefined && existsSync(join(dir, m[1])) ? 0 : 1;
};

async function check(files: string[], cwd: string) {
  const mod = await import("../../../src/cli/roadmap.ts").catch(() => null);
  expect(mod?.roadmapCommand).toBeDefined();
  let out = "";
  const deps = { clock: new FakeClock(0), cwd, out: (t: string) => (out += t), err: () => {} };
  const code = await mod?.roadmapCommand(["check-base", ...files], deps, fakeExec);
  return { code, out };
}

const broken = `Repo: api

## Goal

One goal.

## Acceptance criteria

C1 | kind: unit | run: \`no-such-tool-xyz --go\` | assert: A check whose program is missing.
   run: \`no-such-tool-xyz --go\`
   pass: exit code 0
   tools: none
C2 | kind: unit | run: \`bash checks/helper.sh\` | assert: A check whose script file is missing.
   run: \`bash checks/helper.sh\`
   pass: exit code 0
   tools: bash
C3 | kind: unit | run: \`test -e feature.txt\` | assert: A check that fails by assertion on the base.
   run: \`test -e feature.txt\`
   pass: exit code 0
   tools: bash
`;

describe("devd roadmap check-base broken checks", () => {
  test("names a missing program and a missing script as broken and keeps an assertion failure", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "card.md"), broken);
    const r = await check([join(dir, "card.md")], dir);
    expect(r.code).toBe(1);
    expect(r.out.split("\n").filter((l) => l !== "")).toEqual([
      `broken, not a pass on base: ${join(dir, "card.md")}: no-such-tool-xyz --go (program no-such-tool-xyz does not exist)`,
      `broken, not a pass on base: ${join(dir, "card.md")}: bash checks/helper.sh (file checks/helper.sh does not exist)`,
    ]);
  });

  test("reads checks/ from beside the card file, and the helper then resolves", async () => {
    const dir = tempDir();
    const cards = tempDir();
    mkdirSync(join(cards, "checks"));
    writeFileSync(join(cards, "checks", "helper.sh"), "");
    writeFileSync(join(cards, "card.md"), broken);
    const r = await check([join(cards, "card.md")], dir);
    // the empty helper exits 0, so it is run from the resolved path and reported as passing
    expect(ran).toContain(`bash ${join(cards, "checks", "helper.sh")}`);
    expect(r.out).toContain(`passes on base: ${join(cards, "card.md")}: bash checks/helper.sh\n`);
    expect(r.out).not.toContain("does not exist (file");
  });

  test("keeps a check whose quoted text holds a separator, and names a missing bun test file", async () => {
    const dir = tempDir();
    const text = broken
      .replace("no-such-tool-xyz --go", "bash -c 'a || no-such-tool-xyz'")
      .replace("bash checks/helper.sh", "bun test test/absent.test.ts");
    writeFileSync(join(dir, "card.md"), text);
    const r = await check([join(dir, "card.md")], dir);
    expect(r.out).toBe(
      `broken, not a pass on base: ${join(dir, "card.md")}: bun test test/absent.test.ts (file test/absent.test.ts does not exist)\n`,
    );
    // the quoted command reaches the executor whole, fails there and is kept
    expect(ran).toContain("bash -c 'a || no-such-tool-xyz'");
  });

  test("does not read a bun option value as a file", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test", "a.test.ts"), "");
    const text = broken.replace(
      "bash checks/helper.sh",
      "bun test test/a.test.ts -t 'src/x.ts handles it' --timeout 5000",
    );
    writeFileSync(join(dir, "card.md"), text);
    const r = await check([join(dir, "card.md")], dir);
    expect(r.out).not.toContain("src/x.ts");
    expect(r.out).not.toContain("5000");
  });

  test("names a bun test run whose preload file is missing", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test", "a.test.ts"), "");
    const text = broken.replace(
      "bash checks/helper.sh",
      "bun test test/a.test.ts --preload ./setup.ts",
    );
    writeFileSync(join(dir, "card.md"), text);
    const r = await check([join(dir, "card.md")], dir);
    expect(r.out).toContain("(file ./setup.ts does not exist)");
  });

  test("names a missing bare config file of a bun option", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test", "a.test.ts"), "");
    const text = broken.replace(
      "bash checks/helper.sh",
      "bun test test/a.test.ts --env-file .env.test",
    );
    writeFileSync(join(dir, "card.md"), text);
    const r = await check([join(dir, "card.md")], dir);
    expect(r.out).toContain("(file .env.test does not exist)");
  });

  test("names a bun test run whose second file is missing", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test", "a.test.ts"), "");
    const text = broken.replace("bash checks/helper.sh", "bun test test/a.test.ts test/b.test.ts");
    writeFileSync(join(dir, "card.md"), text);
    const r = await check([join(dir, "card.md")], dir);
    expect(r.out).toContain("(file test/b.test.ts does not exist)");
  });

  test("runs only the checks of the repo of the current folder", async () => {
    const dir = tempDir();
    const two = broken
      .replace("Repo: api", "Repo: api\nRepo: web")
      .replace(
        "kind: unit | run: `no-such-tool-xyz --go`",
        "kind: unit | repo: web | run: `no-such-tool-xyz --go`",
      )
      .replace(
        "kind: unit | run: `bash checks/helper.sh`",
        "kind: unit | repo: api | run: `test -e base.txt`",
      )
      .replace(
        "kind: unit | run: `test -e feature.txt`",
        "kind: unit | repo: api | run: `test -e feature.txt`",
      );
    writeFileSync(join(dir, "base.txt"), "");
    writeFileSync(join(dir, "card.md"), two);
    const api = await check(["--repo", "api", join(dir, "card.md")], dir);
    expect(api.out).toContain("not run here:");
    expect(api.out).toContain(`passes on base: ${join(dir, "card.md")}: test -e base.txt`);
    expect(api.out).not.toContain("broken");
    const web = await check(["--repo", "web", join(dir, "card.md")], dir);
    expect(web.out).toContain("broken, not a pass on base:");
  });
});

describe("devd roadmap check-base", () => {
  test("names a check that passes on the base and exits 1", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "base.txt"), "");
    writeFileSync(join(dir, "card.md"), card);
    const r = await check([join(dir, "card.md")], dir);
    expect(r.code).toBe(1);
    expect(r.out.split("\n").filter((l) => l !== "")).toEqual([
      `passes on base: ${join(dir, "card.md")}: test -e base.txt`,
      `passes on base: ${join(dir, "card.md")}: FOO=1 test -e base.txt`,
    ]);
  });

  test("keeps failing, missing and post-deploy checks and exits 0", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "card.md"), card);
    const r = await check([join(dir, "card.md")], dir);
    expect(r).toEqual({ code: 0, out: "" });
  });
});

describe("devd roadmap check-base of several repos", () => {
  test("runs each check in its own repo folder and reports every pass and broken check once", async () => {
    const api = tempDir();
    const web = tempDir();
    const cwd = tempDir();
    writeFileSync(join(api, "base.txt"), "");
    const two = `Repo: api
Repo: web

## Goal

One goal.

## Acceptance criteria

C1 | kind: unit | repo: api | run: \`test -e base.txt\` | assert: Passes on the api base.
   repo: api
   run: \`test -e base.txt\`
   pass: exit code 0
   tools: bash
C2 | kind: unit | repo: web | run: \`test -e base.txt\` | assert: The web folder lacks the file, so it fails by assertion and is kept.
   repo: web
   run: \`test -e base.txt\`
   pass: exit code 0
   tools: bash
C3 | kind: unit | repo: web | run: \`no-such-tool-xyz\` | assert: Broken in web.
   repo: web
   run: \`no-such-tool-xyz\`
   pass: exit code 0
   tools: none
`;
    writeFileSync(join(cwd, "card.md"), two);
    const r = await check(
      ["--repo", `api=${api}`, "--repo", `web=${web}`, join(cwd, "card.md")],
      cwd,
    );
    expect(r.code).toBe(1);
    expect(r.out.split("\n").filter((l) => l !== "")).toEqual([
      `broken, not a pass on base: ${join(cwd, "card.md")}: no-such-tool-xyz (program no-such-tool-xyz does not exist)`,
      `passes on base: ${join(cwd, "card.md")}: test -e base.txt`,
    ]);
    const only = await check(["--repo", `api=${api}`, join(cwd, "card.md")], cwd);
    expect(only.out).toContain("(repo web was not given with --repo)");
  });
});

describe("devd roadmap check-base repo of a check without repo:", () => {
  test("runs it in the folder of the one repo that was given, from any cwd", async () => {
    const api = tempDir();
    const cwd = tempDir();
    writeFileSync(join(api, "base.txt"), "");
    writeFileSync(join(cwd, "card.md"), card);
    const r = await check(["--repo", `api=${api}`, join(cwd, "card.md")], cwd);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`passes on base: ${join(cwd, "card.md")}: test -e base.txt`);
  });
});
