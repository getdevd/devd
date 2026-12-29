/**
 * The cause lines of a fix card: how code reads them, how `devd review spec` admits a text with
 * them, and how `devd card reproduce` stores the runs they rest on.
 * Command: bun test test/unit/cards/card-cause.test.ts
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { storeDraft } from "../../helpers/spec-draft.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const CRITERIA = "\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const BASE = "a".repeat(40);
const CMD = "bash scripts/t.sh";

const lines = (over: { blames?: string; quotes?: string[]; command?: string } = {}) =>
  [
    `Failing command: \`${over.command ?? CMD}\``,
    "Cause of failure: the budget kills two files.",
    `Blames: ${over.blames ?? "code"}`,
    ...(over.quotes ?? ["boom: budget"]).map((q) => `Quote: "${q}"`),
  ].join("\n");
const card = (body: string) => `# T\n\n## Goal\n\ng\n\n${body}\n${CRITERIA}`;

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const dir = checkoutDir();
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: { p: { repo: dir } }, spec: { rounds: 5 } }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS\n", usage: USAGE }));
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const db = join(home, ".devd", "devd.db");
  const withStore = <T>(f: (s: Store) => T): T => {
    const s = Store.open(db, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      // On a base without the cause runs this fails by assertion, not by a TypeError.
      expect(typeof s.value.recordCauseRun).toBe("function");
      return f(s.value);
    } finally {
      s.value.close();
    }
  };
  const deps = (): CliDeps & { errText: () => string } => {
    let err = "";
    return {
      clock,
      env: { HOME: home },
      cwd: dir,
      out: () => {},
      err: (t) => {
        err += t;
      },
      errText: () => err,
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
    };
  };
  const spec = async (text: string) => {
    const path = join(dir, "draft.md");
    writeFileSync(path, text);
    storeDraft(db, "A-1", path);
    const d = deps();
    const code = await main(["review", "spec", path, "--card", "A-1", "--project", "p"], d);
    return { code, err: d.errText(), rounds: withStore((s) => s.specReviewsForCard("A-1").length) };
  };
  const run = (exit_code: number, output: string, command = CMD) =>
    withStore((s) =>
      s.recordCauseRun({ card: "A-1", rev: 1, base: BASE, command, exit_code, output }),
    );
  return { home, dir, spec, run, withStore, deps, clock };
}

describe("spec review admits a text with a cause only with the runs that support it", () => {
  test("a fence closes only with its own character and a length at least as long", async () => {
    const t = setup();
    const inner = `\`\`\`\`\n\`\`\`\n${lines()}\n\`\`\`\`\n`;
    expect((await t.spec(card(inner))).err).not.toContain("spec-no-repro");
    const short = `\`\`\`\n~~~\n\`\`\`\n${lines()}\n`;
    expect((await t.spec(card(short))).err).toContain("spec-no-repro");
  });

  test("a text with all lines and no stored run is refused, and stores no round", async () => {
    const t = setup();
    const r = await t.spec(card(lines()));
    expect(r.err).toContain("refused spec-no-repro");
    expect(r.err).toContain("no run");
    expect(r.rounds).toBe(0);
    const blockers = t.withStore((s) => s.listBlockers({ card: "A-1" }));
    expect(blockers.map((b) => b.cause)).toContain("spec-review.no-repro");
  });

  test("a text with some lines and not all is refused as spec-no-repro and names the missing line", async () => {
    const t = setup();
    const without = (drop: string) =>
      card(
        lines()
          .split("\n")
          .filter((l) => !l.startsWith(drop))
          .join("\n"),
      );
    const missing: [string, string][] = [
      ["Cause of failure:", "Cause of failure"],
      ["Blames:", "Blames"],
      ["Quote:", "Quote"],
      ["Failing command:", "Failing command"],
    ];
    for (const [drop, named] of missing) {
      const r = await t.spec(without(drop));
      expect(r.err).toContain("refused spec-no-repro");
      expect(r.err).toContain(named);
      expect(r.rounds).toBe(0);
    }
  });

  test("a text with the lines only inside a code fence is not read", async () => {
    const t = setup();
    const r = await t.spec(card(`\`\`\`\n${lines()}\n\`\`\``));
    expect(r.err).not.toContain("spec-no-repro");
    expect(r.rounds).toBe(1);
  });

  test("a run with exit code 0 blamed on code is refused; a failed run with a whole-line quote passes", async () => {
    const t = setup();
    t.run(0, "all fine\n");
    expect((await t.spec(card(lines({ quotes: ["all fine"] })))).err).toContain("spec-no-repro");
    t.run(1, "x\n  boom: budget  \nend\n");
    const ok1 = await t.spec(card(lines({ quotes: ["boom: budget"] })));
    expect(ok1.err).not.toContain("spec-no-repro");
    expect(ok1.rounds).toBe(1);
  });

  test("a quote that is part of a line, or invented, is refused", async () => {
    const t = setup();
    t.run(1, "boom: budget exceeded\n");
    expect((await t.spec(card(lines({ quotes: ["boom: budget"] })))).err).toContain("whole line");
    expect((await t.spec(card(lines({ quotes: ["never printed"] })))).err).toContain("whole line");
  });

  test("blaming the gate needs a passing run and a quote from it", async () => {
    const t = setup();
    t.run(1, "boom: budget\n");
    const text = card(lines({ blames: "gate", quotes: ["boom: budget", "fine now"] }));
    expect((await t.spec(text)).err).toContain("spec-no-repro");
    t.run(0, "fine now\n");
    const r = await t.spec(text);
    expect(r.err).not.toContain("spec-no-repro");
    expect(r.rounds).toBe(1);
  });

  test("a failing command edited after the run is refused until a new run exists", async () => {
    const t = setup();
    t.run(1, "boom: budget\n");
    const r = await t.spec(card(lines({ command: "bash scripts/other.sh" })));
    expect(r.err).toContain("no run");
  });

  test("a text with no cause lines is reviewed as before", async () => {
    const t = setup();
    expect((await t.spec(card("plain"))).rounds).toBe(1);
  });
});

type Ran = { exit: number; out: string };

/** A process runner: git answers a fixed base commit; `sh -c <command>` is answered by `shell`. */
function fakeProcesses(shell: (command: string, n: number) => Ran) {
  const shells: string[] = [];
  const exec: NonNullable<CliDeps["exec"]> = async (req) => {
    const result = (exitCode: number, stdout: string) =>
      ok({
        pid: 1,
        exitCode,
        signal: null,
        timedOut: false,
        stdout,
        stderr: "",
        truncated: false,
        durationMs: 1,
      });
    if (req.cmd === "git")
      return result(0, (req.args ?? []).includes("rev-parse") ? `${BASE}\n` : "");
    const command = (req.args ?? [])[1] ?? "";
    shells.push(command);
    const r = shell(command, shells.length);
    return result(r.exit, r.out);
  };
  return { exec, shells };
}

describe("devd card reproduce", () => {
  async function reproduce(
    text: string,
    shell: (command: string, n: number) => Ran,
    env: Record<string, string> = {},
    testCmd: string[] = ["bash", "scripts/test-run.sh"],
  ) {
    const root = checkoutDir();
    mkdirSync(join(root, ".devd"));
    writeFileSync(
      join(root, ".devd", "config.json"),
      JSON.stringify({
        lint: ["true"],
        test: testCmd,
        test_report: "junit.xml",
        default_branch: "main",
      }),
    );
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ connections: {}, projects: { p: { repo: root } }, spec: { rounds: 5 } }),
    );
    const db = join(home, ".devd", "devd.db");
    const path = join(root, "draft.md");
    writeFileSync(path, text);
    storeDraft(db, "A-1", path);
    const procs = fakeProcesses(shell);
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_800_000_000_000),
      env: { HOME: home, ...env },
      cwd: root,
      out: () => {},
      err: (t) => {
        err += t;
      },
      exec: procs.exec,
      which: () => null,
      tracker: fakeFactory({}).factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no runner");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
    };
    const code = await main(["card", "reproduce", "--card", "A-1"], deps);
    const s = Store.open(db, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    expect(typeof s.value.causeRuns).toBe("function");
    const runs = s.value.causeRuns("A-1");
    s.value.close();
    return { code, runs, err, shells: procs.shells };
  }

  test("stores one run with command, exit code, output and base commit; the secret is replaced", async () => {
    const r = await reproduce(card(lines()), () => ({ exit: 1, out: "boom: pw-1a2b3c4d\n" }), {
      SHOP_PW: "pw-1a2b3c4d",
      DEVD_VERIFIER_SECRET_NAMES: "SHOP_PW",
    });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.shells).toEqual([CMD]);
    expect(r.runs).toHaveLength(1);
    expect(r.runs[0]).toMatchObject({
      command: CMD,
      exit_code: 1,
      base: BASE,
      output: "boom: SHOP_PW\n",
    });
    expect(JSON.stringify(r.runs)).not.toContain("pw-1a2b3c4d");
  });

  test("a command that holds a session secret is stored as the card holds it, so its run counts", async () => {
    const command = "curl -H pw-1a2b3c4d http://x";
    const r = await reproduce(card(lines({ command })), () => ({ exit: 1, out: "o\n" }), {
      SHOP_PW: "pw-1a2b3c4d",
      DEVD_VERIFIER_SECRET_NAMES: "SHOP_PW",
    });
    expect(r.runs[0]?.command).toBe(command);
  });

  test("an output of 9000 characters is stored as its last 8000", async () => {
    const r = await reproduce(card(lines()), () => ({
      exit: 1,
      out: `${"x".repeat(8989)}\ntail-line\n`,
    }));
    const out = r.runs[0]?.output ?? "";
    expect(out.startsWith("[output cut: first 1000 characters left out]\n")).toBe(true);
    expect(out.split("\n").slice(1).join("\n")).toHaveLength(8000);
    expect(out.endsWith("tail-line\n")).toBe(true);
  });

  test("blaming the gate runs up to 3 times and stops at the first exit 0", async () => {
    const flips = await reproduce(card(lines({ blames: "gate" })), (_c, n) => ({
      exit: n >= 2 ? 0 : 1,
      out: "o\n",
    }));
    expect(flips.runs.map((x) => x.exit_code)).toEqual([1, 0]);
    const always = await reproduce(card(lines({ blames: "environment" })), () => ({
      exit: 1,
      out: "o\n",
    }));
    expect(always.runs.map((x) => x.exit_code)).toEqual([1, 1, 1]);
    const once = await reproduce(card(lines()), () => ({ exit: 1, out: "o\n" }));
    expect(once.runs).toHaveLength(1);
  });

  test("a bun test command is refused when the repo test command is another one", async () => {
    const r = await reproduce(card(lines({ command: "bun test test/x.test.ts" })), () => ({
      exit: 1,
      out: "",
    }));
    expect(r.code).toBe(2);
    expect(r.err).toContain("bun test");
    expect(r.runs).toEqual([]);
    expect(r.shells).toEqual([]);
    const allowed = await reproduce(
      card(lines({ command: "bun test test/x.test.ts" })),
      () => ({ exit: 1, out: "f\n" }),
      {},
      ["bun", "test"],
    );
    expect(allowed.runs).toHaveLength(1);
  });
});
