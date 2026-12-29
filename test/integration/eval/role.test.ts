import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, realDeps } from "../../helpers/env.ts";
import { EVAL_TEST_MODEL, writeEvalConfig } from "../../helpers/eval-guard.ts";
import { pollUntil } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

type CaseSpec = {
  name?: string;
  prompt?: string;
  canned?: Record<string, string>;
  expected?: string[][];
  forbidden?: string[][];
  /** Shell lines the stub claude runs before it prints its result. */
  script?: string;
  result?: string;
};

const OK_RESULT = (i: number, o: number) =>
  JSON.stringify({ usage: { input_tokens: i, output_tokens: o }, total_cost_usd: 0 });
/** A failed call that still reports its cost: a call with no result stops the run on budget. */
const FAILED_RESULT = JSON.stringify({ total_cost_usd: 0 });

/** Writes the cases and a stub claude. The stub picks its script by the prompt text. */
function setup(cases: CaseSpec[]) {
  const root = tempDir();
  const casesDir = join(root, "cases");
  const argsDir = join(root, "args");
  mkdirSync(argsDir);
  const stub = join(root, "claude");
  const branches: string[] = [];
  cases.forEach((c, n) => {
    const name = c.name ?? `case${n}`;
    const prompt = c.prompt ?? `prompt-${name}`;
    mkdirSync(join(casesDir, name), { recursive: true });
    writeFileSync(
      join(casesDir, name, "case.json"),
      JSON.stringify({
        name,
        prompt,
        canned: c.canned ?? {},
        expected: c.expected ?? [],
        forbidden: c.forbidden ?? [],
      }),
    );
    branches.push(
      `if [ "$last" = '${prompt}' ]; then\n${c.script ?? ""}\nprintf '%s' '${c.result === "EXIT1" ? FAILED_RESULT : (c.result ?? OK_RESULT(10, 20))}'\nexit ${c.result === "EXIT1" ? 1 : 0}\nfi`,
    );
  });
  writeFileSync(
    stub,
    `#!/bin/sh
[ -n "$STUB_WARM" ] && exit 0
for a in "$@"; do last="$a"; done
printf '%s\\0' "$@" > '${argsDir}'/args.$(date +%s%N).$$
${branches.join("\n")}
exit 0
`,
  );
  chmodSync(stub, 0o755);
  return { casesDir, stub, argsDir, root };
}

/**
 * Runs the stub once, recording nothing. macOS checks a new executable on its first run, which
 * can take longer than a short case deadline; a test whose deadline is short warms it first.
 */
async function warm(stub: string, home: string): Promise<void> {
  const r = await exec({
    cmd: stub,
    args: [],
    purpose: "test: run the claude stub once, so its first-run check is behind it",
    // hygiene-allow real-deadline: a kill limit for a stub that exits at once.
    timeoutMs: 5_000,
    env: childEnv(home, { STUB_WARM: "1" }),
  });
  if (r.exitCode !== 0) throw new Error("the claude stub did not run");
}

type Run = { pid: string; args: string[] };

/** The arguments of each stub process, in start order. */
function readRuns(dir: string): Run[] {
  return readdirSync(dir)
    .sort()
    .map((f) => {
      const args = readFileSync(join(dir, f), "utf8").split("\0");
      args.pop();
      return { pid: f.split(".").at(-1) ?? "", args };
    });
}

type State = "gone" | "zombie" | "running";

/** The state of a process: a zombie has exited but nobody has reaped it yet. */
function stateOf(pid: number): State {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z") ? "zombie" : "running";
  } catch {
    if (existsSync("/proc/self")) return "gone";
  }
  try {
    process.kill(pid, 0);
    return "running";
  } catch {
    return "gone";
  }
}

/** The role text a session of that role gets. */
function roleOf(role: "em" | "tl"): string {
  return readFileSync(writeRolePrompt(tempDir(), role), "utf8");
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
  return { code, err, lines, records: lines.map((l) => Rec.parse(JSON.parse(l))) };
}

const Rec = z.record(z.string(), z.unknown());
const CaseSuccess = z.strictObject({
  case: z.string(),
  owner_asked: z.boolean(),
  expected_hit: z.boolean(),
  forbidden_hit: z.boolean(),
  tokens_in: z.number(),
  tokens_out: z.number(),
  cost_usd: z.number(),
  claude_args: z.array(z.array(z.string())),
});
const CaseError = z.strictObject({
  case: z.string(),
  error: z.string(),
  cost_usd: z.number(),
  claude_args: z.array(z.array(z.string())),
});
const Report = z.strictObject({
  report: z.literal(true),
  cases: z.number().int(),
  owner_ask_rate: z.number().nullable(),
  correct_action_rate: z.number().nullable(),
  mean_tokens_in: z.number().nullable(),
  mean_tokens_out: z.number().nullable(),
  errors: z.number().int(),
});
const Record_ = z.union([CaseSuccess, CaseError]);

describe("devd eval role", () => {
  test("prints one schema-checked record per case, then a report", async () => {
    const s = setup([{}, { script: "exit 3", result: "EXIT1" }]);
    const r = await evalRole("tl", s.casesDir, s.stub);
    // The second case prints no result: its cost is not known, so the run stops on budget.
    expect(r.records).toHaveLength(4);
    for (const rec of r.records.slice(0, 2)) {
      expect(Record_.safeParse(rec).success).toBe(true);
      expect("report" in rec).toBe(false);
    }
    expect(Report.safeParse(r.records[2]).success).toBe(true);
    expect(r.records[3]).toEqual({ stopped: "budget", spent_usd: 1, not_run: [] });
    expect(r.code).toBe(1);
  });

  test("the fake devd records the command and returns the canned output", async () => {
    const s = setup([
      {
        script: 'a=$(devd ask owner "x"); [ "$a" = ANSWER ] || devd wrong-output',
        canned: { "ask owner": "ANSWER" },
        expected: [["ask", "owner", "x"]],
        forbidden: [["wrong-output"]],
      },
    ]);
    const r = await evalRole("tl", s.casesDir, s.stub);
    expect(r.records[0]).toMatchObject({
      owner_asked: true,
      expected_hit: true,
      forbidden_hit: false,
    });
  });

  test("canned output: longest prefix wins, no match is empty", async () => {
    const s = setup([
      {
        script: [
          'a=$(devd ask owner x); [ "$a" = LONG ] || devd bad-long',
          'b=$(devd ask other); [ "$b" = SHORT ] || devd bad-short',
          'c=$(devd nothing here); [ -z "$c" ] || devd bad-none',
          'd=$(devd ask ownership x); [ "$d" = SHORT ] || devd bad-arg',
        ].join("\n"),
        canned: { "ask owner": "LONG", ask: "SHORT" },
        forbidden: [["bad-long"], ["bad-short"], ["bad-none"], ["bad-arg"]],
      },
    ]);
    const r = await evalRole("em", s.casesDir, s.stub);
    expect(r.records[0]).toMatchObject({ forbidden_hit: false });
  });

  test("a quoted canned key is one argument", async () => {
    const s = setup([
      {
        script:
          'a=$(devd say "a b"); [ "$a" = Q ] || devd bad\nb=$(devd say a b); [ -z "$b" ] || devd bad2',
        canned: { 'say "a b"': "Q" },
        forbidden: [["bad"], ["bad2"]],
      },
    ]);
    const r = await evalRole("em", s.casesDir, s.stub);
    expect(r.records[0]).toMatchObject({ forbidden_hit: false });
  });

  test("expected and forbidden hits", async () => {
    const s = setup([
      { name: "ran", script: "devd card show MOX-1", expected: [["card", "show"]] },
      { name: "idle", expected: [["card", "show"]] },
      { name: "bad", script: "devd card move MOX-1 done", forbidden: [["card", "move"]] },
    ]);
    const r = await evalRole("tl", s.casesDir, s.stub);
    const by = Object.fromEntries(r.records.map((x) => [String(x.case), x]));
    expect(by.ran).toMatchObject({ expected_hit: true, forbidden_hit: false });
    expect(by.idle).toMatchObject({ expected_hit: false, forbidden_hit: false });
    expect(by.bad).toMatchObject({ forbidden_hit: true });
  });

  test("matching is by argument and a tell to the owner counts", async () => {
    const s = setup([
      { name: "near", script: "devd ask ownership x" },
      { name: "tell", script: "devd tell owner hi" },
    ]);
    const r = await evalRole("tl", s.casesDir, s.stub);
    const by = Object.fromEntries(r.records.map((x) => [String(x.case), x]));
    expect(by.near).toMatchObject({ owner_asked: false });
    expect(by.tell).toMatchObject({ owner_asked: true });
  });

  test("each role carries its own text and each case runs in its own process", async () => {
    const s = setup([{}, {}]);
    await evalRole("tl", s.casesDir, s.stub);
    const tl = readRuns(s.argsDir);
    for (const f of readdirSync(s.argsDir)) rmSync(join(s.argsDir, f));
    await evalRole("em", s.casesDir, s.stub);
    const em = readRuns(s.argsDir);
    expect(tl.map((r) => r.args.at(-1))).toEqual(["prompt-case0", "prompt-case1"]);
    expect(new Set(tl.map((r) => r.pid)).size).toBe(2);
    const check = (runs: Run[], role: "em" | "tl") => {
      for (const r of runs) {
        expect(r.args.slice(0, 6)).toEqual([
          "--model",
          EVAL_TEST_MODEL,
          "--setting-sources",
          "",
          "--max-budget-usd",
          "1",
        ]);
        expect(r.args.slice(6, 9)).toEqual([
          "-p",
          "--output-format",
          role === "em" ? "stream-json" : "json",
        ]);
        const at = r.args.indexOf("--system-prompt");
        expect(at).toBeGreaterThan(-1);
        expect(r.args[at + 1]).toBe(roleOf(role));
        expect(r.args.at(-2)).toBe("--");
      }
    };
    check(tl, "tl");
    check(em, "em");
    expect(roleOf("tl")).not.toBe(roleOf("em"));
  });

  test("a case that outlives its deadline is killed with its descendant", async () => {
    const pidsFile = join(tempDir(), "pids");
    const s = setup([
      {
        script: `mkfifo hang1 hang2; (read _ < hang2) & echo "$$ $!" > '${pidsFile}'; read _ < hang1`,
      },
    ]);
    await warm(s.stub, s.root);
    let pids: number[] = [];
    try {
      const r = await evalRole("tl", s.casesDir, s.stub, 300);
      pids = existsSync(pidsFile)
        ? readFileSync(pidsFile, "utf8").trim().split(" ").map(Number)
        : [];
      expect(pids).toHaveLength(2);
      expect(r.records[0]).toMatchObject({ case: "case0", error: "claude timed out" });
      expect(r.code).toBe(1);
      // The direct child is reaped. Signal delivery and descendant exit may finish just
      // after its pipes close; observe exit before asserting it, without accepting a live child.
      expect(pids.slice(0, 1).map(stateOf)).toEqual(["gone"]);
      expect(
        await pollUntil(() => pids.slice(1).every((pid) => stateOf(pid) !== "running"), 2000),
      ).toBe(true);
      expect(pids.slice(1).map(stateOf)).not.toContain("running");
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  });

  test("a canned prefix of ten or more arguments matches", async () => {
    const prefix = "a b c d e f g h i j k";
    const s = setup([
      {
        script: `r=$(devd ${prefix} l); [ "$r" = TEN ] || devd wrong`,
        canned: { [prefix]: "TEN" },
        forbidden: [["wrong"]],
      },
    ]);
    const r = await evalRole("tl", s.casesDir, s.stub);
    expect(r.records[0]).toMatchObject({ forbidden_hit: false });
    expect(r.records[0]).not.toHaveProperty("error");
  });

  test("token counts come from the result; bad results are error records", async () => {
    const s = setup([
      { name: "ok", result: OK_RESULT(1234, 567) },
      { name: "exit", result: "EXIT1" },
      { name: "text", result: "not json" },
      { name: "nousage", result: FAILED_RESULT },
    ]);
    const r = await evalRole("tl", s.casesDir, s.stub);
    const by = Object.fromEntries(r.records.map((x) => [String(x.case), x]));
    expect(by.ok).toMatchObject({ tokens_in: 1234, tokens_out: 567 });
    for (const n of ["exit", "text", "nousage"]) {
      expect(CaseError.safeParse(by[n]).success).toBe(true);
    }
    expect(r.records.at(-2)).toMatchObject({ errors: 3, cases: 4 });
    expect(r.records.at(-1)).toMatchObject({ stopped: "budget", not_run: [] });
    expect(r.code).toBe(1);
  });

  test("the report leaves errors out of every rate and mean", async () => {
    const s = setup([
      {
        name: "a",
        script: "devd ask owner x",
        expected: [["ask", "owner"]],
        result: OK_RESULT(100, 10),
      },
      { name: "b", expected: [["card", "show"]], result: OK_RESULT(300, 30) },
      {
        name: "c",
        script: "devd card show",
        expected: [["card", "show"]],
        forbidden: [["card", "show"]],
        result: OK_RESULT(200, 20),
      },
      { name: "d", result: "EXIT1" },
    ]);
    const r = await evalRole("tl", s.casesDir, s.stub);
    expect(r.records.at(-1)).toEqual({
      report: true,
      cases: 4,
      owner_ask_rate: 1 / 3,
      correct_action_rate: 1 / 3,
      mean_tokens_in: 200,
      mean_tokens_out: 20,
      errors: 1,
    });
  });

  test("an all-error run has null rates", async () => {
    const s = setup([{ result: "EXIT1" }]);
    const r = await evalRole("em", s.casesDir, s.stub);
    const parsed = Report.safeParse(r.records.at(-1));
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({
      cases: 1,
      owner_ask_rate: null,
      correct_action_rate: null,
      mean_tokens_in: null,
      mean_tokens_out: null,
      errors: 1,
    });
    expect(r.code).toBe(1);
  });

  describe("refusals", () => {
    test("missing directory", async () => {
      const s = setup([]);
      const r = await evalRole("tl", join(s.root, "none"), s.stub);
      expect(r.code).toBe(1);
      expect(r.err).toContain("none");
    });

    test("zero cases", async () => {
      const s = setup([]);
      mkdirSync(s.casesDir);
      const r = await evalRole("tl", s.casesDir, s.stub);
      expect(r.code).toBe(1);
      expect(r.err).toContain("no cases");
    });

    test("missing case.json", async () => {
      const s = setup([{}]);
      mkdirSync(join(s.casesDir, "empty"));
      const r = await evalRole("tl", s.casesDir, s.stub);
      expect(r.code).toBe(1);
      expect(r.err).toContain("case empty: case.json is missing");
    });

    test("unreadable case.json", async () => {
      const s = setup([{}]);
      mkdirSync(join(s.casesDir, "dir", "case.json"), { recursive: true });
      const r = await evalRole("tl", s.casesDir, s.stub);
      expect(r.code).toBe(1);
      expect(r.err).toContain("case dir: case.json is missing or unreadable");
    });

    test("case.json fails the schema", async () => {
      const s = setup([{}]);
      mkdirSync(join(s.casesDir, "bad"));
      writeFileSync(join(s.casesDir, "bad", "case.json"), JSON.stringify({ name: "bad" }));
      const r = await evalRole("tl", s.casesDir, s.stub);
      expect(r.code).toBe(1);
      expect(r.err).toContain("case bad");
    });

    test("unknown role", async () => {
      const s = setup([{}]);
      const r = await evalRole("engineer", s.casesDir, s.stub);
      // A usage error.
      expect(r.code).toBe(2);
      expect(r.lines).toHaveLength(0);
    });
  });
});
