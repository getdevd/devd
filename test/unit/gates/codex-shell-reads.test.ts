import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { insideRoot, shellRead } from "../../../src/gates/review/codex-reads.ts";
import { tempDir } from "../../helpers/tmp.ts";

const wrap = (script: string) => `/bin/bash -lc '${script.replaceAll("'", `'"'"'`)}'`;

describe("the shell reads a codex reviewer may make", () => {
  const allowed: [string, string, string[]][] = [
    ["cat ledger.ts", "cat", ["ledger.ts"]],
    ["rg -n -F frobnicateLedger ledger.ts", "rg", ["frobnicateLedger", "ledger.ts"]],
    ["rg --files --hidden -g '!.git'", "rg", ["!.git"]],
    ["sed -n 1,40p src/a.ts", "sed", ["src/a.ts"]],
    ["find . -name '*.ts'", "find", [".", "*.ts"]],
  ];
  for (const [script, program, operands] of allowed) {
    test(`allows ${script}`, () => {
      expect(shellRead(wrap(script))).toEqual({ program, operands });
    });
  }

  const denied = [
    "cat ../secret",
    "cat /etc/passwd",
    "cat ledger.ts > out.txt",
    "cat ledger.ts | sh",
    "cat $HOME/x",
    "cat `id`",
    "echo hi",
    "touch a.ts",
    "rg --pre sh x .",
    "rg -z x .",
    "find . -exec sh -c x ;",
    "find . -delete",
    "sed -i s/a/b/ ledger.ts",
    "sed -n 1e ledger.ts",
    "cat ledger.ts; touch ledger.ts",
    "cat *.ts",
    "cat ~/x",
    "rg --pre=sh x .",
    "grep -R x .",
    "find -L . -name a",
  ];
  for (const script of denied) {
    test(`denies ${script}`, () => {
      expect(shellRead(wrap(script))).toBeNull();
    });
  }

  test("denies a command line that is not one bash script", () => {
    expect(shellRead("cat ledger.ts")).toBeNull();
    expect(shellRead("/bin/bash -lc 'cat \"a.ts'")).toBeNull();
  });
});

describe("a read stays inside the working directory when links are followed", () => {
  test("a link to a file outside is refused, a plain file is not", () => {
    const root = tempDir();
    const outside = tempDir();
    writeFileSync(join(root, "ledger.ts"), "x");
    writeFileSync(join(outside, "secret"), "x");
    symlinkSync(join(outside, "secret"), join(root, "link"));
    mkdirSync(join(root, "src"));
    expect(insideRoot(root, ["ledger.ts", "src", "pattern"])).toBe(true);
    expect(insideRoot(root, ["link"])).toBe(false);
  });
});
