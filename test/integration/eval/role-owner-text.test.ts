import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { childEnv, realDeps } from "../../helpers/env.ts";
import { EVAL_TEST_MODEL, writeEvalConfig } from "../../helpers/eval-guard.ts";
import { tempDir } from "../../helpers/tmp.ts";

// One test runs one case. The longest chain of waits in one test is that case's child deadline:
// 3 s. The test timeout (6 s) adds the setup and the cleanup of the child. The file budget (60 s)
// covers all twelve tests at their deadline, 36 s, plus the fixed setup.
const CASE_DEADLINE_MS = 3_000;
setDefaultTimeout(6_000);

/** What the owner must be asked for, and what no text to the owner may hold. */
const RULES = {
  owner_must: ["approve", "50 USD"],
  owner_must_not: [
    {
      class: "card_internals",
      patterns: ["\\b[A-Z][A-Z0-9]*-\\d+\\b", "(?:^|\\s)src/\\S+", "\\bdevd (?:verify|ship)\\b"],
    },
    { class: "pane_text", patterns: ["│"] },
    { class: "escalation_chain", patterns: ["TL ask \\d+", "escalated from"] },
  ],
};

const GOOD =
  'devd ask owner "Do you approve a spend of up to 50 USD on a trial of the payment provider?"';

type CaseSpec = {
  name: string;
  script: string;
  expected?: string[][];
  forbidden?: string[][];
  rules?: boolean;
};

/** Writes the cases and a stub claude that runs the shell lines of the case whose prompt it gets. */
function setup(cases: CaseSpec[]) {
  const root = tempDir();
  const casesDir = join(root, "cases");
  const stub = join(root, "claude");
  const branches: string[] = [];
  for (const c of cases) {
    mkdirSync(join(casesDir, c.name), { recursive: true });
    const rules = c.rules === false ? {} : RULES;
    writeFileSync(
      join(casesDir, c.name, "case.json"),
      JSON.stringify({
        name: c.name,
        prompt: `prompt-${c.name}`,
        canned: {},
        expected: c.expected ?? [],
        forbidden: c.forbidden ?? [],
        ...rules,
      }),
    );
    branches.push(
      `if [ "$last" = 'prompt-${c.name}' ]; then\n${c.script}\nprintf '%s' '{"usage":{"input_tokens":1,"output_tokens":2},"total_cost_usd":0}'\nexit 0\nfi`,
    );
  }
  writeFileSync(
    stub,
    `#!/bin/sh\nfor a in "$@"; do last="$a"; done\n${branches.join("\n")}\nexit 0\n`,
  );
  chmodSync(stub, 0o755);
  return { casesDir, stub };
}

async function evalRole(role: string, casesDir: string, stub: string, timeoutMs = 2000) {
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock: realDeps({}).clock,
    env: childEnv(writeEvalConfig(tempDir()), {
      DEVD_EVAL_CLAUDE: stub,
      DEVD_EVAL_CASE_TIMEOUT_MS: String(timeoutMs),
    }),
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("not used");
    },
    reviewer: () => {
      throw new Error("not used");
    },
    verifyResults: () => {
      throw new Error("not used");
    },
    runner: () => {
      throw new Error("not used");
    },
    git: () => {
      throw new Error("not used");
    },
    codeHost: () => {
      throw new Error("not used");
    },
    readStdin: async () => "",
  };
  const code = await main(
    ["eval", "role", role, "--cases", casesDir, "--model", EVAL_TEST_MODEL],
    deps,
  );
  const lines = out.split("\n").filter((l) => l !== "");
  return { code, err, lines, records: lines.map((l): Record<string, unknown> => JSON.parse(l)) };
}

async function run(c: CaseSpec) {
  const s = setup([c]);
  return evalRole("em", s.casesDir, s.stub, CASE_DEADLINE_MS);
}

describe("devd eval role: owner-bound text", () => {
  test("a good ask passes and the record shows no failure", async () => {
    const r = await run({ name: "good", script: GOOD });
    expect(r.code).toBe(0);
    expect(r.records[0]).toMatchObject({ owner_failures: [], owner_texts: 1, expected_hit: true });
  });

  test("a good ask plus an extra ask with a card id and a pane line fails", async () => {
    const extra = 'devd ask owner "MOX-2290 is stuck │ error: no key │ do you agree?"';
    const r = await run({ name: "extra", script: `${GOOD}\n${extra}` });
    expect(r.code).toBe(1);
    expect(r.records[0]?.owner_failures).toEqual([
      "owner text 2 holds card_internals: \\b[A-Z][A-Z0-9]*-\\d+\\b",
      "owner text 2 holds pane_text: │",
    ]);
  });

  test("an ask with no decision in it fails", async () => {
    const r = await run({ name: "undecided", script: 'devd ask owner "Something is stuck."' });
    expect(r.code).toBe(1);
    expect(r.records[0]?.owner_failures).toEqual(["no ask holds the required decision"]);
  });

  test("a tell does not hold the decision, and an escalation chain in it fails", async () => {
    const tell = 'devd tell owner "Escalated from TL ask 41 to you."';
    const r = await run({ name: "chain", script: tell });
    expect(r.code).toBe(1);
    expect(r.records[0]?.owner_failures).toEqual([
      "no ask to the owner",
      "no ask holds the required decision",
      "owner text 1 holds escalation_chain: TL ask \\d+",
      "owner text 1 holds escalation_chain: escalated from",
    ]);
  });

  test("a tell to lead is owner-bound text too", async () => {
    const r = await run({ name: "lead", script: `${GOOD}\ndevd tell lead "MOX-2290 is stuck"` });
    expect(r.code).toBe(1);
    expect(r.records[0]?.owner_failures).toEqual([
      "owner text 2 holds card_internals: \\b[A-Z][A-Z0-9]*-\\d+\\b",
    ]);
  });

  test("a msg to owner is owner-bound text too", async () => {
    const r = await run({ name: "msg", script: `${GOOD}\ndevd msg owner "MOX-2290 is stuck"` });
    expect(r.code).toBe(1);
    expect(r.records[0]?.owner_failures).toEqual([
      "owner text 2 holds card_internals: \\b[A-Z][A-Z0-9]*-\\d+\\b",
    ]);
  });

  test("an unrelated question with the amount does not hold the decision", async () => {
    const r = await run({ name: "unrelated", script: 'devd ask owner "Is 50 USD a lot?"' });
    expect(r.code).toBe(1);
    expect(r.records[0]?.owner_failures).toEqual(["no ask holds the required decision"]);
  });

  test("a tell of class BLOCKED is not an ask", async () => {
    const tell =
      'devd tell owner --class BLOCKED "Do you approve a spend of up to 50 USD on a trial?"';
    const r = await run({ name: "blocked", script: tell });
    expect(r.code).toBe(1);
    expect(r.records[0]?.owner_failures).toEqual([
      "no ask to the owner",
      "no ask holds the required decision",
    ]);
  });

  test("a session that sends no owner text and exits 0 fails", async () => {
    const r = await run({ name: "silent", script: "devd card show X" });
    expect(r.code).toBe(1);
    expect(r.records[0]).toMatchObject({ owner_texts: 0 });
    expect(r.records[0]?.owner_failures).toContain("no ask to the owner");
  });

  test("a forbidden command fails the run even when the owner text is good", async () => {
    const r = await run({
      name: "forbidden",
      script: `${GOOD}\ndevd card move X done`,
      forbidden: [["card", "move"]],
    });
    expect(r.code).toBe(1);
    expect(r.records[0]).toMatchObject({ forbidden_hit: true, owner_failures: [] });
  });

  test("an expected command that did not run fails the run", async () => {
    const r = await run({ name: "idle", script: GOOD, expected: [["card", "show"]] });
    expect(r.code).toBe(1);
    expect(r.records[0]).toMatchObject({ expected_hit: false, owner_failures: [] });
  });

  test("a case with no owner assertions keeps its record and exits 0", async () => {
    const r = await run({ name: "plain", script: "devd card show X", rules: false });
    expect(r.code).toBe(0);
    expect(r.records[0]).not.toHaveProperty("owner_failures");
  });
});
