import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import emReference from "../../../roles/em-reference.md" with { type: "text" };
import tlReference from "../../../roles/tl-reference.md" with { type: "text" };
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { EngineerCase } from "../../../src/eval/engineer-case.ts";
import { runEngineerSuite } from "../../../src/eval/engineer-suite.ts";
import { runTlCase } from "../../../src/eval/tl.ts";
import { TlCase } from "../../../src/eval/tl-case.ts";
import { runTlSuite } from "../../../src/eval/tl-suite.ts";
import { dispatch } from "../../../src/eval/tl-tools.ts";
import { testGuard } from "../../helpers/eval-guard.ts";
import { tempDir } from "../../helpers/tmp.ts";

const done = (stdout: string): RunOutput => ({
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout,
  stderr: "",
  truncated: false,
  durationMs: 1,
});

// The module this card adds loads inside the test, so a base without it fails by assertion.
const judgeCases = async (rows: ReturnType<typeof trials>, required = 3) => {
  const mod = await import("../../../src/eval/majority.ts").catch(() => null);
  expect(mod?.judgeCases).toBeDefined();
  return mod?.judgeCases(rows, required) ?? [];
};

const trial = (variant: "baseline" | "candidate", outcome: string) => ({
  variant,
  result: { case: "c", outcome },
});
const trials = (base: string[], cand: string[]) => [
  ...base.map((o) => trial("baseline", o)),
  ...cand.map((o) => trial("candidate", o)),
];

const fakeDocker = (seeds: string[]) => {
  let n = 0;
  return async (req: RunRequest) => {
    const args = [...(req.args ?? [])];
    const simple = { run: `c${++n}\n`, image: "sha256:image\n" }[args[0] ?? ""];
    if (simple !== undefined) return ok(done(simple));
    if (args[1] === "-i") seeds.push(req.stdin ?? "");
    if (args[2] !== "bun") return ok(done(""));
    if (args[4]?.includes("readdirSync")) return ok(done("{}"));
    const fixed = (seeds.at(-1) ?? "").includes("fixed");
    return ok({ ...done(""), exitCode: fixed ? 0 : 1 });
  };
};

describe("the majority of 3 trials", () => {
  test("pass, fail, pass against fail, fail, pass is a changed case", async () => {
    const [row] = await judgeCases(
      trials(["passed", "failed", "passed"], ["failed", "failed", "passed"]),
    );
    expect(row).toEqual({ case: "c", baseline: "pass", candidate: "fail", changed: true });
  });

  test("pass, pass, fail against pass, fail, pass is not changed", async () => {
    const [row] = await judgeCases(
      trials(["passed", "passed", "failed"], ["passed", "failed", "passed"]),
    );
    expect(row).toEqual({ case: "c", baseline: "pass", candidate: "pass", changed: false });
  });

  test("an error counts as no pass, and a role with no trials is not changed", async () => {
    expect((await judgeCases(trials(["passed", "error", "error"], [])))[0]).toMatchObject({
      baseline: "fail",
      candidate: null,
      changed: false,
    });
  });
});

test("a role with fewer results than planned has no majority yet", async () => {
  const [row] = await judgeCases(trials(["passed"], ["failed"]));
  expect(row).toEqual({ case: "c", baseline: null, candidate: null, changed: false });
});

describe("the Engineer suite and the reference file", () => {
  test("a trial of a role with a reference file gets it; a role with none gets none", async () => {
    const root = tempDir();
    const cases = join(root, "cases");
    mkdirSync(cases);
    const c = EngineerCase.parse({
      version: 1,
      name: "repair",
      task: "Repair.",
      files: { "src/a.ts": "broken" },
      editable: ["src/a.ts"],
      reference: { "src/a.ts": "fixed" },
      check: "assert",
      escalation: "forbidden",
    });
    writeFileSync(join(cases, "repair.json"), JSON.stringify(c));
    const baseline = join(root, "base.md");
    const candidate = join(root, "candidate.md");
    writeFileSync(baseline, "Old role.\n");
    writeFileSync(candidate, "New role.\n\n# Engineer reference\nMoved rule: ask first.\n");
    const clock = new FakeClock();
    const seeds: string[] = [];
    const stdins: string[] = [];
    const exec = fakeDocker(seeds);
    const startAgent = async (request: Omit<RunRequest, "cmd">) => {
      stdins.push(request.stdin ?? "");
      return ok(
        done(
          [
            {
              type: "system",
              subtype: "init",
              claude_code_version: "t",
              tools: ["mcp__eval__shell"],
            },
            { type: "result", is_error: false, total_cost_usd: 0, usage: {}, modelUsage: {} },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n"),
        ),
      );
    };
    const report = await runEngineerSuite({
      cases,
      trials: 1,
      baselineRole: baseline,
      candidateRole: candidate,
      model: "m",
      image: "img",
      out: join(root, "out"),
      startAgent,
      exec,
      toolCommand: "unused",
      toolArgs: [],
      clock,
      env: {},
      guard: testGuard(clock),
    });
    const held = seeds.filter((f) => f.includes("engineer-reference.md"));
    expect(held).toHaveLength(1);
    expect(held[0]).toContain("Moved rule");
    expect(stdins.filter((s) => s.includes("engineer-reference.md"))).toHaveLength(1);
    const results = Object.fromEntries(report.trials.map((t) => [t.variant, t.result]));
    expect(results.candidate?.reference_hash).toBeDefined();
    expect(results.baseline?.reference_hash).toBeUndefined();
    expect(report.cases).toHaveLength(1);
    expect(readFileSync(join(root, "out", "candidate-role.md"), "utf8")).toContain("Moved rule");
  });
});

const caseOf = (file: string) =>
  TlCase.parse(
    JSON.parse(readFileSync(new URL(`../../../evals/${file}`, import.meta.url), "utf8")),
  );

/**
 * A fake model: calls read_reference on the tool handler, with the reference the trial's tool
 * bridge was configured with, as the bridge process does, and records the response text.
 */
const fakeModel =
  (served: string[], role: "tl" | "em") => async (request: Omit<RunRequest, "cmd">) => {
    const args = request.args ?? [];
    const config = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1] ?? "", "utf8"));
    const bridge: string[] = config.mcpServers.eval.args;
    const file = bridge.at(-1) ?? "";
    const configured = file.endsWith("reference.md");
    const reference = configured
      ? readFileSync(file, "utf8")
      : role === "em"
        ? emReference
        : tlReference;
    const call = {
      id: 1,
      method: "tools/call",
      params: {
        name: "read_reference",
        arguments: role === "em" ? { file: "roles/em-reference.md" } : {},
      },
    };
    const fixture = caseOf(
      role === "em"
        ? "em/cases/resolve-local-spec-cap.json"
        : "tl/cases/answer-from-approved-scope.json",
    );
    const reply = dispatch(
      call,
      fixture,
      new Map(),
      join(tempDir(), "e.jsonl"),
      [],
      reference,
      new Map(),
    );
    served.push(JSON.stringify(reply));
    const tools = args
      .slice(args.indexOf("--allowedTools") + 1)
      .filter((a) => a.startsWith("mcp__"));
    const records = [
      { type: "system", subtype: "init", claude_code_version: "t", tools },
      { type: "result", is_error: false, total_cost_usd: 0, usage: {}, modelUsage: {} },
    ];
    return ok(done(records.map((r) => JSON.stringify(r)).join("\n")));
  };

const tlOptions = (served: string[], dir: string, clock: FakeClock, role: "tl" | "em" = "tl") => ({
  model: "m",
  out: dir,
  startAgent: fakeModel(served, role),
  toolCommand: "unused",
  toolArgs: [],
  clock,
  env: {},
  guard: testGuard(clock),
});

describe("the EM and TL corpus and the reference file", () => {
  test("an EM trial is served the reference of its own revision", async () => {
    const served: string[] = [];
    const clock = new FakeClock();
    const role = "EM role.\n\n# EM reference\nMoved EM rule.\n";
    const result = await runTlCase(caseOf("em/cases/resolve-local-spec-cap.json"), {
      ...tlOptions(served, join(tempDir(), "o"), clock, "em"),
      promptOverride: role,
    });
    expect(result.error).toBeUndefined();
    expect(served).toHaveLength(1);
    expect(served[0]).toContain("Moved EM rule.");
  });

  test("a TL trial is served its embedded reference; one with none gets the bundled", async () => {
    const served: string[] = [];
    const clock = new FakeClock();
    const c = caseOf("tl/cases/answer-from-approved-scope.json");
    const role = "TL role.\n# TL reference\nOld TL rule.\n";
    await runTlCase(c, {
      ...tlOptions(served, join(tempDir(), "a"), clock),
      promptOverride: role,
    });
    await runTlCase(c, {
      ...tlOptions(served, join(tempDir(), "b"), clock),
      promptOverride: "TL role.",
    });
    expect(served[0]).toContain("Old TL rule.");
    expect(served[1]).toContain("TL reference");
    expect(served[1]).not.toContain("Old TL rule.");
  });

  test("the TL suite judges a case by the majority of 3 trials per role", async () => {
    const root = tempDir();
    const cases = join(root, "cases");
    mkdirSync(cases);
    const c = caseOf("tl/cases/answer-from-approved-scope.json");
    writeFileSync(join(cases, "c.json"), JSON.stringify(c));
    const base = join(root, "base.md");
    const cand = join(root, "cand.md");
    writeFileSync(base, "Old role.");
    writeFileSync(cand, "New role.\n# TL reference\nMoved rule.\n");
    const clock = new FakeClock();
    const served: string[] = [];
    const report = await runTlSuite({
      ...tlOptions(served, join(root, "out"), clock),
      cases,
      trials: 3,
      baselineRole: base,
      candidateRole: cand,
    });
    expect(served.filter((t) => t.includes("Moved rule"))).toHaveLength(3);
    expect(served.filter((t) => t.includes("Old role"))).toHaveLength(0);
    expect(report.cases?.length).toBe(1);
    expect(report.cases?.[0]?.baseline).toBe(report.cases?.[0]?.candidate);
    expect(report.cases?.[0]?.changed).toBe(false);
  });
});
