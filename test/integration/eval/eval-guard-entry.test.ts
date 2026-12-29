/**
 * Every paid `devd eval` subcommand goes through the guard: its claude calls carry the cap,
 * the exact model, no settings, a `--tools` list and the eval environment; its codex calls a
 * forced ChatGPT login and no API key; and the run ends with the cost line. The model processes
 * are fakes: a stub `claude` for `role`, the `evalAgent`, `evalDocker` and `evalCodex` seams.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { type RunOutput, type RunRequest, run } from "../../../src/core/run.ts";
import { untilDeadline } from "../../../src/eval/engineer.ts";
import { EngineerCase } from "../../../src/eval/engineer-case.ts";
import {
  EVAL_CLAUDE_ENV,
  EvalGuard,
  type PriceRow,
  TRIAL_WINDOW_MS,
} from "../../../src/eval/guard.ts";
import { childEnv } from "../../helpers/env.ts";
import { codexLogin, writeEvalConfig } from "../../helpers/eval-guard.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MODEL = "m-1";
/** A row with the model's limits; the guard does not read them. Budget 1 gives a first cap of 1. */
const ROW: PriceRow = {
  input: 1,
  cache_read: 0.1,
  cache_write: 2,
  output: 5,
  context_tokens: 95_000,
  max_output_tokens: 2_000,
};
const START = 1_000_000;
const API_LOGIN = "Logged in using an API key";

const PAID = [
  "role",
  "tl",
  "em",
  "tl-suite",
  "em-suite",
  "engineer",
  "engineer-suite",
  "review",
  "spec-review",
  "replay-judge",
  "roadmap",
  "roadmap-replay",
  "verifier",
  "answerer-replay",
  "release",
];
const UNPAID = [
  "extract",
  "replay-extract",
  "replay-gate",
  "review-gate",
  "review-extract",
  "review-plant",
  "review-partial",
  "review-trend",
  // The model's own tools inside a trial: no model call.
  "tl-tools",
  "engineer-tools",
];

const flag = (args: readonly string[], name: string) => args[args.indexOf(name) + 1];

const output = (o: Partial<RunOutput>): RunOutput => ({
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  truncated: false,
  durationMs: 1,
  ...o,
});

/** The guard's claude shape on a call: the cap, model, settings, tools and environment. */
function expectShaped(
  args: readonly string[],
  env: Record<string, string | undefined>,
  cap: string,
) {
  expect(args.slice(0, 6)).toEqual([
    "--model",
    MODEL,
    "--setting-sources",
    "",
    "--max-budget-usd",
    cap,
  ]);
  expect(args.filter((a) => a === "--model")).toHaveLength(1);
  expect(args).toContain("--tools");
  expect(flag(args, "--tools")).not.toMatch(/Task|Agent/);
  for (const [k, v] of Object.entries(EVAL_CLAUDE_ENV)) expect(env[k]).toBe(v);
}

/** A home with a price row for MODEL, the fake clock and a CLI runner. */
function world() {
  const home = writeEvalConfig(tempDir(), MODEL, ROW);
  const clock = new SupervisedClock(START);
  const cli = async (argv: readonly string[], extra: Partial<CliDeps> = {}) => {
    const out: string[] = [];
    const errs: string[] = [];
    const deps: CliDeps = {
      clock,
      env: childEnv(home, { OPENAI_API_KEY: "planted-key" }),
      cwd: home,
      out: (t) => out.push(t),
      err: (t) => errs.push(t),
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
      evalCodex: codexLogin(),
      ...extra,
    };
    const code = await main(["eval", ...argv], deps);
    return { code, out: out.join(""), err: errs.join("") };
  };
  return { home, clock, cli };
}

type AgentCall = { args: string[]; env: Record<string, string | undefined> };

/**
 * A fake claude for tl, em and engineer: its result reports `report(cap)` USD; `during` runs
 * while the call is open.
 */
function agent(
  report: (cap: number) => number,
  o: { exitCode?: number; during?: (args: string[]) => void } = {},
) {
  const calls: AgentCall[] = [];
  const fn: NonNullable<CliDeps["evalAgent"]> = async (req) => {
    const args = [...(req.args ?? [])];
    calls.push({ args, env: { ...req.env } });
    o.during?.(args);
    const stdout = [
      { type: "system", subtype: "init", claude_code_version: "t", tools: ["mcp__eval__devd"] },
      {
        type: "result",
        is_error: false,
        total_cost_usd: report(Number(flag(args, "--max-budget-usd"))),
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: { [MODEL]: {} },
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n");
    return ok(output({ stdout, exitCode: o.exitCode ?? 0 }));
  };
  return { fn, calls };
}

/** A call that spends its whole cap. */
const atCap = (cap: number) => cap;

const TL_CASE = join(REPO_ROOT, "evals", "tl", "cases", "fill-free-slot.json");
const EM_CASE = join(REPO_ROOT, "evals", "em", "cases", "avoid-duplicate-tl.json");
const ENGINEER_CASE = join(REPO_ROOT, "evals", "engineer", "cases", "inclusive-limit.json");
const REPLAY = join(REPO_ROOT, "test", "fixtures", "em-replay");
const ROLE_CASES: [string, string][] = [
  ["tl", TL_CASE],
  ["em", EM_CASE],
];
const SUITE_CASES: [string, string][] = [
  ["tl-suite", TL_CASE],
  ["em-suite", EM_CASE],
];

/** A directory holding one case file. */
function caseDir(file: string): string {
  const dir = tempDir();
  copyFileSync(file, join(dir, "case.json"));
  return dir;
}

type DockerCall = { args: string[]; purpose: string; at: number; timeoutMs: number };

/** The files a seed call writes under /work, by their path in the case. */
function workFiles(stdin: string | undefined): Record<string, string> {
  const all = z.record(z.string(), z.string()).parse(JSON.parse(stdin ?? "{}"));
  return Object.fromEntries(
    Object.entries(all)
      .filter(([k]) => k.startsWith("/work/"))
      .map(([k, v]) => [k.slice(6), v]),
  );
}

/**
 * A fake docker for the engineer runner. A grader passes when the container holds the case's
 * reference files. `stall` makes a call run to its limit; it gets the call and the clock.
 */
function docker(
  clock: SupervisedClock,
  stall: (c: DockerCall) => number = () => 0,
  o: { solved?: boolean } = {},
) {
  const c = EngineerCase.parse(JSON.parse(readFileSync(ENGINEER_CASE, "utf8")));
  const calls: DockerCall[] = [];
  const seeded = new Map<string, Record<string, string>>();
  let n = 0;
  /** The files a snapshot reads: with `solved`, the agent wrote the reference files. */
  const snapshot = (files: Record<string, string>) =>
    JSON.stringify(o.solved ? { ...files, ...c.reference } : files);
  /** A `docker exec`: a seed records the files; a grader passes on the reference files. */
  const exec = (req: RunRequest, args: string[]): RunOutput => {
    if (args[1] === "-i") {
      seeded.set(args[2] ?? "", workFiles(req.stdin));
      return output({});
    }
    const files = seeded.get(args[1] ?? "") ?? {};
    if (req.purpose !== "trusted evaluation grader")
      return output({ stdout: args.includes("-e") ? snapshot(files) : "" });
    const solved = Object.entries(c.reference).every(([k, v]) => files[k] === v);
    return output({ exitCode: solved ? 0 : 1 });
  };
  /** The answer of a call that ran: by what it does. */
  const answer = (req: RunRequest, args: string[]): RunOutput => {
    if (args[0] === "run") return output({ stdout: `c${++n}\n` });
    if (args[0] === "image") return output({ stdout: "sha256:image\n" });
    return args[0] === "exec" ? exec(req, args) : output({});
  };
  const fn: NonNullable<CliDeps["evalDocker"]> = async (req) => {
    const args = [...(req.args ?? [])];
    const call = { args, purpose: req.purpose, at: clock.now(), timeoutMs: req.timeoutMs };
    calls.push(call);
    const work = stall(call);
    clock.advance(Math.min(work, req.timeoutMs));
    if (work >= req.timeoutMs)
      return ok(output({ exitCode: null, signal: "SIGKILL", timedOut: true }));
    return ok(answer(req, args));
  };
  return { fn, calls };
}

describe("the router's eval subcommands", () => {
  test("each is listed as paid or not paid", () => {
    const read = (...p: string[]) => readFileSync(join(REPO_ROOT, "src", ...p), "utf8");
    const router = read("cli", "router.ts");
    const block = router.slice(
      router.indexOf('"eval",'),
      router.indexOf("usage: devd eval extract"),
    );
    const reviews = read("cli", "eval-review.ts");
    const main = read("cli", "main.ts");
    const named = [
      ...block.matchAll(/args\[0\] === "([a-z-]+)"/g),
      ...router.matchAll(/\["([a-z-]+)", eval[A-Za-z]+Command\],/g),
      ...reviews.slice(reviews.indexOf("REVIEW_EVALS")).matchAll(/\["([a-z-]+)", eval/g),
      ...main.matchAll(/Bun\.argv\[3\] === "([a-z-]+)"/g),
    ].map((m) => m[1]);
    expect(named.length).toBe(new Set(named).size);
    expect(new Set(named)).toEqual(new Set([...PAID, ...UNPAID]));
  });
});

describe("claude-only entry points", () => {
  for (const [name, file] of ROLE_CASES) {
    test(`eval ${name}: one call with the guard's shape and the cost line`, async () => {
      const w = world();
      const a = agent(() => 0.3);
      const out = join(tempDir(), "out");
      const r = await w.cli([name, "--case", file, "--out", out, "--model", MODEL], {
        evalAgent: a.fn,
      });
      expect(a.calls).toHaveLength(1);
      const call = a.calls[0];
      if (call === undefined) throw new Error("no call");
      expectShaped(call.args, call.env, "1");
      expect(r.err).toContain("eval cost: 0.30 USD of 1.00 USD; 1 trials; stopped: none");
      const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
      expect(result.cost_usd).toBeCloseTo(0.3, 9);
      expect(result.claude_args[0].slice(0, 6)).toEqual(call.args.slice(0, 6));
    });
  }

  for (const name of ["tl", "tl-suite", "engineer", "engineer-suite"]) {
    test(`eval ${name}: --budget-usd 6 and a model with no price exit 2 with no call`, async () => {
      const w = world();
      const a = agent(() => 0);
      const args = name.endsWith("suite")
        ? ["--cases", caseDir(name.startsWith("tl") ? TL_CASE : ENGINEER_CASE)]
        : ["--case", name === "tl" ? TL_CASE : ENGINEER_CASE];
      const image = name.startsWith("engineer") ? ["--image", "img"] : [];
      const attempt = (...more: string[]) =>
        w.cli([name, ...args, ...image, "--out", join(tempDir(), "out"), ...more], {
          evalAgent: a.fn,
        });
      expect((await attempt("--model", MODEL, "--budget-usd", "6")).code).toBe(2);
      const unpriced = await attempt("--model", "other");
      expect(unpriced.code).toBe(2);
      expect(unpriced.err).toContain("no price for other");
      expect((await attempt()).code).toBe(2);
      expect(a.calls).toHaveLength(0);
    });
  }

  test("eval tl: rows with a 1M context or with no limits both make a call at the full budget", async () => {
    const w = world();
    writeEvalConfig(w.home, "big", {
      ...ROW,
      context_tokens: 1_000_000,
      max_output_tokens: 128_000,
    });
    writeEvalConfig(w.home, "bare", { input: 1, cache_read: 0.1, cache_write: 2, output: 5 });
    for (const model of ["big", "bare"]) {
      const a = agent(() => 0.1);
      await w.cli(["tl", "--case", TL_CASE, "--out", join(tempDir(), "out"), "--model", model], {
        evalAgent: a.fn,
      });
      expect(a.calls).toHaveLength(1);
      expect(flag(a.calls[0]?.args ?? [], "--max-budget-usd")).toBe("1");
    }
  });

  for (const [name, file] of SUITE_CASES) {
    test(`eval ${name}: 3 trials whose calls report their cap stop on budget after the first`, async () => {
      const w = world();
      const a = agent(atCap);
      const r = await w.cli(
        [
          name,
          "--cases",
          caseDir(file),
          "--out",
          join(tempDir(), "out"),
          "--model",
          MODEL,
          "--trials",
          "3",
        ],
        { evalAgent: a.fn },
      );
      expect(a.calls).toHaveLength(1);
      expectShaped(a.calls[0]?.args ?? [], a.calls[0]?.env ?? {}, "1");
      expect(r.code).toBe(1);
      const report = JSON.parse(r.out.split("\n")[0] ?? "");
      expect(report.complete).toBe(false);
      expect(report.stopped.stopped).toBe("budget");
      expect(report.stopped.not_run).toHaveLength(2);
      expect(r.err).toContain("eval cost: 1.00 USD of 1.00 USD; 1 trials; stopped: budget");
    });
  }
});

describe("engineer", () => {
  test("eval engineer: one call with the guard's shape; a failed agent run keeps its cost", async () => {
    const w = world();
    const d = docker(w.clock);
    const a = agent(() => 0.4, { exitCode: 1 });
    const out = join(tempDir(), "out");
    const r = await w.cli(
      ["engineer", "--case", ENGINEER_CASE, "--out", out, "--model", MODEL, "--image", "img"],
      { evalAgent: a.fn, evalDocker: d.fn },
    );
    expect(a.calls).toHaveLength(1);
    expectShaped(a.calls[0]?.args ?? [], a.calls[0]?.env ?? {}, "1");
    expect(r.code).toBe(1);
    const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
    expect(result.outcome).toBe("error");
    expect(result.cost_usd).toBeCloseTo(0.4, 9);
    expect(r.err).toContain("eval cost: 0.40 USD of 1.00 USD; 1 trials; stopped: none");
  });

  test("eval engineer-suite: 3 trials whose calls report their cap stop on budget after the first", async () => {
    const w = world();
    const d = docker(w.clock);
    const a = agent(atCap);
    const r = await w.cli(
      [
        "engineer-suite",
        "--cases",
        caseDir(ENGINEER_CASE),
        "--out",
        join(tempDir(), "out"),
        "--model",
        MODEL,
        "--image",
        "img",
        "--trials",
        "3",
      ],
      { evalAgent: a.fn, evalDocker: d.fn },
    );
    expect(a.calls).toHaveLength(1);
    expect(r.code).toBe(1);
    const report = JSON.parse(r.out.split("\n")[0] ?? "");
    expect(report.stopped).toMatchObject({ stopped: "budget" });
    expect(report.stopped.not_run).toHaveLength(2);
  });

  test("a trial that passes, then whose cleanup crosses the deadline, stops on time and exits 1", async () => {
    const w = world();
    let agentDone = false;
    const d = docker(
      w.clock,
      (c) => (agentDone && c.args[0] === "rm" ? Number.POSITIVE_INFINITY : 0),
      { solved: true },
    );
    const a = agent(() => 0.1, {
      during: (args) => {
        // The agent ran the case's tests through the bridge, and they passed.
        const mcp = z
          .object({ mcpServers: z.object({ eval: z.object({ args: z.array(z.string()) }) }) })
          .parse(JSON.parse(readFileSync(flag(args, "--mcp-config") ?? "", "utf8")));
        writeFileSync(mcp.mcpServers.eval.args.at(-2) ?? "", '{"args":["verify"],"code":0}\n');
        w.clock.advance(START + 539_000 - w.clock.now());
        agentDone = true;
      },
    });
    const r = await w.cli(
      [
        "engineer",
        "--case",
        ENGINEER_CASE,
        "--out",
        join(tempDir(), "out"),
        "--model",
        MODEL,
        "--image",
        "img",
      ],
      { evalAgent: a.fn, evalDocker: d.fn },
    );
    expect(r.out).toContain('"outcome":"passed"');
    expect(r.out).toContain('{"stopped":"time","spent_usd":0.1,"not_run":[]}');
    expect(r.code).toBe(1);
  });

  test("a model that ends 1 s before the deadline: the grader and the stalled cleanups end in time", async () => {
    const w = world();
    let agentDone = false;
    const d = docker(w.clock, (c) => {
      if (!agentDone) return 0;
      if (c.purpose === "trusted evaluation grader") return 120_000;
      return c.args[0] === "rm" ? Number.POSITIVE_INFINITY : 0;
    });
    let bridge: string[] = [];
    const a = agent(() => 0.1, {
      during: (args) => {
        const mcp = z
          .object({ mcpServers: z.object({ eval: z.object({ args: z.array(z.string()) }) }) })
          .parse(JSON.parse(readFileSync(flag(args, "--mcp-config") ?? "", "utf8")));
        bridge = mcp.mcpServers.eval.args;
        w.clock.advance(START + 539_000 - w.clock.now());
        agentDone = true;
      },
    });
    const r = await w.cli(
      [
        "engineer",
        "--case",
        ENGINEER_CASE,
        "--out",
        join(tempDir(), "out"),
        "--model",
        MODEL,
        "--image",
        "img",
      ],
      { evalAgent: a.fn, evalDocker: d.fn },
    );
    expect(a.calls).toHaveLength(1);
    const after = d.calls.filter((c) => c.at >= START + 539_000);
    const grader = after.find((c) => c.purpose === "trusted evaluation grader");
    expect(grader?.timeoutMs).toBe(1_000);
    for (const c of d.calls.filter((x) => x.args[0] !== "rm"))
      expect(c.at + c.timeoutMs).toBeLessThanOrEqual(START + 540_000);
    for (const c of d.calls.filter((x) => x.args[0] === "rm"))
      expect(c.at + c.timeoutMs).toBeLessThanOrEqual(START + 595_000);
    // Every container's main process waits until the absolute deadline, read inside the
    // container, so the container stops then and takes its exec'd tool and grader processes
    // with it, whatever happens to the client and however slow the start.
    const runs = d.calls.filter((x) => x.args[0] === "run");
    expect(runs.length).toBeGreaterThanOrEqual(2);
    // The wait is the absolute deadline less the container's own clock when it runs, and
    // nothing more: written out here, not taken from the helper.
    const main = `const ms=${START + 540_000}-Date.now();if(ms>0)await Bun.sleep(ms);`;
    for (const c of runs) expect(c.args.slice(-3)).toEqual(["bun", "-e", main]);
    expect(w.clock.now()).toBeLessThanOrEqual(START + 600_000);
    // The trial reached the deadline: the run stopped on time, though no trial was left.
    expect(r.out).toContain('{"stopped":"time","spent_usd":0.1,"not_run":[]}');
    expect(r.err).toContain("eval cost: 0.10 USD of 1.00 USD; 1 trials; stopped: time");
    // The tool bridge of the agent got the deadline.
    expect(bridge.at(-1)).toBe(String(START + 540_000));
  });
});

describe("role", () => {
  /** Cases and a stub claude that logs its arguments and environment and reports `usd` USD. */
  function roleSetup(n: number, usd = 1) {
    const root = tempDir();
    const cases = join(root, "cases");
    const log = join(root, "log");
    mkdirSync(log);
    for (let i = 0; i < n; i++) {
      mkdirSync(join(cases, `case${i}`), { recursive: true });
      writeFileSync(
        join(cases, `case${i}`, "case.json"),
        JSON.stringify({
          name: `case${i}`,
          prompt: `p${i}`,
          canned: {},
          expected: [],
          forbidden: [],
        }),
      );
    }
    const stub = join(root, "claude");
    writeFileSync(
      stub,
      `#!/bin/sh
printf '%s\\0' "$@" > '${log}'/args.$$
printf '%s|%s|%s' "$DISABLE_COMPACT" "$DISABLE_AUTO_COMPACT" "$CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC" > '${log}'/env.$$
printf '%s' '{"total_cost_usd":${usd},"usage":{"input_tokens":1,"output_tokens":1}}'
`,
    );
    chmodSync(stub, 0o755);
    const runs = () =>
      readdirSync(log)
        .filter((f) => f.startsWith("args."))
        .map((f) => ({
          args: readFileSync(join(log, f), "utf8").split("\0").slice(0, -1),
          env: readFileSync(join(log, f.replace("args.", "env.")), "utf8"),
        }));
    return { cases, stub, runs };
  }

  test("3 cases whose calls report their cap or more: one call with the guard's shape, then a budget stop", async () => {
    const w = world();
    const s = roleSetup(3);
    const env = childEnv(w.home, { DEVD_EVAL_CLAUDE: s.stub });
    const r = await w.cli(["role", "tl", "--cases", s.cases, "--model", MODEL], { env });
    const runs = s.runs();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.args.slice(0, 6)).toEqual([
      "--model",
      MODEL,
      "--setting-sources",
      "",
      "--max-budget-usd",
      "1",
    ]);
    expect(runs[0]?.args).toContain("--tools");
    expect(runs[0]?.env).toBe("1|1|1");
    expect(r.code).toBe(1);
    expect(r.out).toContain('{"stopped":"budget","spent_usd":1,"not_run":["case1","case2"]}');
    expect(r.err).toContain("eval cost: 1.00 USD of 1.00 USD; 1 trials; stopped: budget");
  });

  test("5 cases at 0.30 a call, budget 1: caps 1, 0.7, 0.4, 0.1; the last crosses; one not run", async () => {
    const w = world();
    const s = roleSetup(5, 0.3);
    const env = childEnv(w.home, { DEVD_EVAL_CLAUDE: s.stub });
    const r = await w.cli(["role", "tl", "--cases", s.cases, "--model", MODEL], { env });
    const caps = s.runs().map((c) => Number(flag(c.args, "--max-budget-usd")));
    expect(caps.sort((x, y) => y - x)).toEqual([1, 0.7, 0.4, 0.1]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('{"stopped":"budget","spent_usd":1.2,"not_run":["case4"]}');
    expect(r.err).toContain("eval cost: 1.20 USD of 1.00 USD; 4 trials; stopped: budget");
  });

  test("no --model exits 2; judged cases need a ChatGPT codex login", async () => {
    const w = world();
    const s = roleSetup(1);
    const env = childEnv(w.home, { DEVD_EVAL_CLAUDE: s.stub });
    expect((await w.cli(["role", "tl", "--cases", s.cases], { env })).code).toBe(2);
    const judged = await w.cli(["role", "em", "--cases", REPLAY, "--model", MODEL], {
      env,
      evalCodex: codexLogin(API_LOGIN),
    });
    expect(judged.code).toBe(2);
    expect(judged.err).toContain("codex cost cannot be bounded: use a ChatGPT login");
    expect(s.runs()).toHaveLength(0);
  });
});

describe("replay-judge", () => {
  test("codex calls carry a forced ChatGPT login and no API key; another login exits 2", async () => {
    const w = world();
    const calls: RunRequest[] = [];
    const login = codexLogin("Logged in using ChatGPT", calls);
    const out = join(tempDir(), "judge.json");
    const args = [
      "replay-judge",
      "--cases",
      REPLAY,
      "--controls",
      join(REPLAY, "judge-controls.json"),
      "--out",
      out,
    ];
    const r = await w.cli(args, { evalCodex: login });
    const judged = calls.filter((c) => c.args?.includes("exec"));
    expect(judged.length).toBeGreaterThan(0);
    for (const c of judged) {
      const a = c.args ?? [];
      expect(a.slice(a.indexOf("exec"), a.indexOf("exec") + 3)).toEqual([
        "exec",
        "-c",
        'forced_login_method="chatgpt"',
      ]);
      expect(c.env?.OPENAI_API_KEY).toBeUndefined();
    }
    expect(r.err).toContain("eval cost: 0.00 USD of 1.00 USD;");
    const refused: RunRequest[] = [];
    const other = await w.cli(args, { evalCodex: codexLogin(API_LOGIN, refused) });
    expect(other.code).toBe(2);
    expect(refused.filter((c) => c.args?.includes("exec"))).toHaveLength(0);
  });
});

describe("the trial deadline", () => {
  test("a container's main process is valid code that ends at once past its deadline", async () => {
    const clock = new SupervisedClock(START);
    const r = await run(
      {
        cmd: "bun",
        args: ["-e", untilDeadline(0)],
        purpose: "test: the container main process past its deadline",
        // hygiene-allow real-deadline: a check that the main process ends, not a wait.
        timeoutMs: 10_000,
      },
      { clock, logger: new MemoryLogger(clock) },
    );
    if (!r.ok) throw new Error("bun did not run");
    expect(r.value.timedOut).toBe(false);
    expect(r.value.exitCode).toBe(0);
  });

  test("a real process a trial starts is killed at the deadline, whatever its own limit", async () => {
    const clock = new SupervisedClock(START);
    // The run started 539.8 s ago: its deadline is 200 ms of real time away.
    const guard = new EvalGuard({ clock, budget: 1, start: START - (TRIAL_WINDOW_MS - 200) });
    const [res] = await guard.each(
      ["sleep"],
      (x) => x,
      () =>
        run(
          {
            cmd: "sleep",
            args: ["30"],
            purpose: "test: a trial process that outlives the deadline",
            // hygiene-allow real-deadline: the process's own limit, longer than the deadline.
            timeoutMs: 60_000,
          },
          { clock, logger: new MemoryLogger(clock) },
        ),
    );
    if (res === undefined || !res.ok) throw new Error("sleep did not run");
    // Killed by the deadline, not by its own limit.
    expect(res.value.timedOut).toBe(false);
    expect(res.value.exitCode).toBeNull();
    expect(res.value.signal).toBe("SIGKILL");
    expect(guard.stopRecord()).toEqual({ stopped: "time", spent_usd: 0, not_run: [] });
  });
});
