import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { EXIT_REVIEW_NO_VERDICT } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { realClock } from "../../helpers/race.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

function setup(envCmd: string | undefined, reviewerCalls = { n: 0 }, throwing = false) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dir = checkoutDir();
  const reviewer = new FakeSpecReviewer(() => {
    reviewerCalls.n++;
    if (throwing) throw new Error("the existing reviewer must not run");
    return ok({ message: "VERDICT: PASS\nreal", usage: USAGE });
  });
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: realClock,
      env: { HOME: home, ...(envCmd === undefined ? {} : { DEVD_REVIEW_SPEC_CMD: envCmd }) },
      cwd: dir,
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
      reviewer: reviewer.factory(),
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
    // A throw from the reviewer stub becomes a code no test expects, so it fails by assertion.
    const code = await main(argv, deps).catch(() => -1);
    return { code, out, err };
  }
  const launches = () => {
    const log = join(home, ".devd", "devd.log");
    return existsSync(log) ? readFileSync(log, "utf8").split("review spec override").length - 1 : 0;
  };
  return { cli, dir, calls: reviewerCalls, launches };
}

function stub(dir: string, name: string, stdout: string, code: number, mode = 0o755) {
  const path = join(dir, name);
  // printf is a shell builtin, so the stub does not depend on PATH.
  const format = stdout.replace(/\n/g, "\\n").replace(/\r/g, "\\r");
  writeFileSync(path, `#!/bin/sh\nprintf '${format}'\nexit ${code}\n`);
  chmodSync(path, mode);
  return path;
}

describe("DEVD_REVIEW_SPEC_CMD", () => {
  const valid: [string, string, number][] = [
    ["pass with newline", "VERDICT: PASS\n", 0],
    ["fail with newline", "VERDICT: FAIL\n- one finding\n", 1],
    ["pass without newline", "VERDICT: PASS", 0],
    ["fail without newline", "VERDICT: FAIL\n- one finding", 1],
  ];
  for (const [name, stdout, code] of valid) {
    test(`valid: ${name}`, async () => {
      const probe = setup(undefined);
      const cmd = stub(probe.dir, "s.sh", stdout, code);
      const t = setup(cmd, { n: 0 }, true);
      const file = join(t.dir, "card.md");
      writeFileSync(
        file,
        "x\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n",
      );
      const r = await t.cli(["review", "spec", file, "--card", "MOX-1"]);
      expect(r.code).toBe(code);
      expect(r.out).toBe(stdout);
    });
  }

  test("passes one argument, with spaces in both paths", async () => {
    const t = setup(undefined);
    const sdir = join(t.dir, "a dir");
    mkdirSync(sdir);
    const rec = join(t.dir, "args.txt");
    const cmd = join(sdir, "stub sh");
    writeFileSync(
      cmd,
      `#!/bin/sh\nprintf '%s\\n' "$#" "$1" > '${rec}'\nprintf 'VERDICT: PASS\\n'\n`,
    );
    chmodSync(cmd, 0o755);
    const t2 = setup(cmd);
    const file = join(t.dir, "my card.md");
    writeFileSync(
      file,
      "x\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n",
    );
    const r = await t2.cli(["review", "spec", file]);
    expect(r.code).toBe(0);
    expect(readFileSync(rec, "utf8")).toBe(`1\n${file}\n`);
  });

  const invalid: [string, string, number][] = [
    ["no verdict", "hello\n", 0],
    ["unknown", "VERDICT: MAYBE\n", 0],
    ["pass exit 1", "VERDICT: PASS\n", 1],
    ["fail exit 0", "VERDICT: FAIL\n- f\n", 0],
    ["fail alone", "VERDICT: FAIL\n", 1],
    ["fail blank", "VERDICT: FAIL\n   \n", 1],
    ["leading text", "note\nVERDICT: PASS\n", 0],
    ["leading blank", "\nVERDICT: PASS\n", 0],
    ["passing", "VERDICT: PASSING\n", 0],
    ["pass extra", "VERDICT: PASS extra\n", 0],
    ["pass exit 5", "VERDICT: PASS\n", 5],
    ["leading space", " VERDICT: PASS\n", 0],
    ["trailing space", "VERDICT: PASS \n", 0],
    ["crlf", "VERDICT: PASS\r\n", 0],
    ["crash", "", 139],
  ];
  for (const [name, stdout, code] of invalid) {
    test(`invalid: ${name}`, async () => {
      const probe = setup(undefined);
      const cmd = stub(probe.dir, "s.sh", stdout, code);
      const t = setup(cmd);
      const r = await t.cli(["review", "spec", join(t.dir, "card.md")]);
      expect(r.code).toBe(EXIT_REVIEW_NO_VERDICT);
      expect(r.out).toBe("");
      expect(r.err).toContain("invalid review output");
      expect(r.err).toContain(stdout);
    });
  }

  test("invalid: killed by a signal after PASS", async () => {
    const probe = setup(undefined);
    const cmd = join(probe.dir, "k.sh");
    writeFileSync(cmd, "#!/bin/sh\nprintf 'VERDICT: PASS\\n'\nkill -9 $$\n");
    chmodSync(cmd, 0o755);
    const r = await setup(cmd).cli(["review", "spec", "f.md"]);
    expect(r.code).toBe(EXIT_REVIEW_NO_VERDICT);
    expect(r.out).toBe("");
    expect(r.err).toContain("invalid review output");
    expect(r.err).toContain("VERDICT: PASS");
  });

  test("an override launches one process", async () => {
    const probe = setup(undefined);
    const t = setup(stub(probe.dir, "s.sh", "VERDICT: PASS\n", 0));
    await t.cli(["review", "spec", "f.md"]);
    expect(t.launches()).toBe(1);
  });

  test("invalid: missing command and non-executable file", async () => {
    const probe = setup(undefined);
    const plain = stub(probe.dir, "p.sh", "VERDICT: PASS\n", 0, 0o644);
    for (const cmd of [join(probe.dir, "nope"), plain]) {
      const r = await setup(cmd).cli(["review", "spec", "f.md"]);
      expect(r.code).toBe(EXIT_REVIEW_NO_VERDICT);
      expect(r.out).toBe("");
      expect(r.err).toContain("invalid review output");
    }
  });

  test("unset or empty uses the existing reviewer once", async () => {
    for (const v of [undefined, ""]) {
      const t = setup(v);
      const file = join(t.dir, "card.md");
      writeFileSync(
        file,
        "# Card\n\nGoal\n\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n",
      );
      const r = await t.cli(["review", "spec", file, "--card", "MOX-1"]);
      expect(r.err).toBe("");
      expect(t.calls.n).toBe(1);
      expect(t.launches()).toBe(0);
      expect(r.out).toBe("VERDICT: PASS\nreal");
      expect(r.code).toBe(0);
    }
  });

  test("a card whose criteria spawn cannot read is refused before the command runs", async () => {
    const probe = setup(undefined);
    const cmd = stub(probe.dir, "pass.sh", "VERDICT: PASS\n", 0);
    const t = setup(cmd);
    const file = join(t.dir, "card.md");
    writeFileSync(file, "# Card\n\n## Criteria\n\n1. \\[unit\\] x\n2. \\[unit\\] y\n");
    const r = await t.cli(["review", "spec", file, "--card", "MOX-1"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("no numbered acceptance criteria");
    expect(r.out).toBe("");
    expect(t.launches()).toBe(0);
    const bare = await t.cli(["review", "spec", file]);
    expect(bare.code).not.toBe(0);
    expect(bare.err).toContain("no numbered acceptance criteria");
    expect(t.launches()).toBe(0);
  });
});
