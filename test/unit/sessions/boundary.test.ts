/**
 * Sessions start only in src/sessions/, and everything Claude-specific about them lives
 * in src/sessions/claude/, so devd 1.6 can add a second runtime behind SessionRunner.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "@swc/core";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { type SourceFile, SourceScan } from "../../helpers/source-scan.ts";

const SOURCES = SourceScan.read(REPO_ROOT, "src");

/** Executables that launch or host a session: the runtime, the unit manager, terminal hosts. */
const SESSION_LAUNCHERS = /(^|\/)(claude|systemd-run|systemctl|launchctl|tmux|screen|script)$/;

/** Words only a Claude session launch, its guard setup or its login check would contain. */
const CLAUDE_RUNTIME =
  /--remote-control|--session-id|--append-system-prompt|--disallowedTools|--permission-mode|hasTrustDialogAccepted|\.claude\.json/;

const inClaude = (rel: string) =>
  rel.startsWith("src/sessions/claude/") || rel.startsWith("src/sessions/macos/");
const inSessions = (rel: string) => rel.startsWith("src/sessions/");

/** The one file that may start systemctl, with a fixed argument list for each call. */
const SYSTEMCTL_FILE = "src/poll/systemctl.ts";
const allowed = (f: string, s: string) =>
  (f === SYSTEMCTL_FILE && s === "systemctl") ||
  (f === "src/poll/launchd.ts" && s === "launchctl") ||
  (f === "src/sessions/linux-launch.ts" && s === "systemd-run") ||
  // The detached full verify: its own unit, not a session.
  (f === "src/cli/verify-detach.ts" && (s === "systemd-run" || s === "systemctl"));

/** What systemctl.ts may import: node builtins only. */
const SYSTEMCTL_IMPORTS = /^node:[a-z/_]+$/;

const SYSTEMCTL_ARGV = [
  JSON.stringify(["--user", "daemon-reload"]),
  JSON.stringify(["--user", "enable", "--now", "devd-poll.timer", "devd-tick-check.timer"]),
  JSON.stringify(["--user", "restart", "devd-poll.timer", "devd-tick-check.timer"]),
  JSON.stringify(["--user", "disable", "--now", "devd-poll.timer", "devd-tick-check.timer"]),
  JSON.stringify(["--user", "enable", "devd-owner-listen.service"]),
  JSON.stringify(["--user", "restart", "devd-owner-listen.service"]),
  JSON.stringify(["--user", "disable", "--now", "devd-owner-listen.service"]),
];

type Ast = { readonly [key: string]: unknown };
const ast = (v: unknown): Ast | null =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v))
    : null;
const type = (v: unknown) => `${ast(v)?.type ?? ""}`;
const nodes = (v: unknown): Ast[] =>
  Array.isArray(v) ? v.flatMap(nodes) : ast(v) ? [ast(v) ?? {}] : [];
function* walk(v: unknown): Generator<Ast> {
  for (const n of nodes(v)) {
    if (typeof n.type === "string") yield n;
    for (const [k, c] of Object.entries(n)) if (k !== "span") yield* walk(c);
  }
}

/** The cmd must be the literal systemctl and args a plain array of string literals. */
function valueProblems(cmd: Ast | undefined, args: Ast | undefined, allowed: readonly string[]) {
  if (type(cmd) !== "StringLiteral" || cmd?.value !== "systemctl") return ["cmd is not systemctl"];
  const elems = nodes(args?.elements);
  const words = elems.map((e) =>
    type(e.expression) === "StringLiteral" ? ast(e.expression)?.value : null,
  );
  if (type(args) !== "ArrayExpression" || elems.some((e) => e.spread !== null)) {
    return ["args is not a plain array literal"];
  }
  return allowed.includes(JSON.stringify(words))
    ? []
    : [`list not allowed: ${JSON.stringify(words)}`];
}

/** One call's problems: its one argument is an object of exactly literal cmd and args. */
function requestProblems(call: Ast, allowed: readonly string[]): string[] {
  const callee = ast(call.callee);
  const args = nodes(call.arguments).map((a) => ast(a.expression));
  const props = nodes(ast(args[0])?.properties);
  const bad = (why: string) => [why];
  if (type(callee) !== "Identifier" || callee?.value !== "runner") return bad("not a runner call");
  if (args.length !== 1 || type(args[0]) !== "ObjectExpression") return bad("not one object");
  const byKey = new Map<string, Ast>();
  for (const p of props) {
    const key = ast(p.key);
    if (type(p) !== "KeyValueProperty" || type(key) !== "Identifier")
      return bad(`property ${type(p)}`);
    byKey.set(`${key?.value}`, ast(p.value) ?? {});
  }
  if ([...byKey.keys()].sort().join() !== "args,cmd" || props.length !== 2) return bad("keys");
  return valueProblems(byKey.get("cmd"), byKey.get("args"), allowed);
}

/** A call's argument list as JSON, keeping each argument apart, read from its first object argument. */
function listOf(call: Ast): string {
  const obj = ast(nodes(call.arguments).map((a) => ast(a.expression))[0]);
  const prop = nodes(obj?.properties).find((p) => ast(p.key)?.value === "args");
  return JSON.stringify(nodes(ast(prop?.value)?.elements).map((e) => ast(e.expression)?.value));
}

/** The file is exported types, then one function holding only a switch of `return runner(...)`. */
function shapeProblems(body: Ast[]): string[] {
  const decl = (n: Ast) => ast(n.declaration);
  const fn = decl(body[body.length - 1] ?? {});
  const types = body.slice(0, -1).filter((n) => type(decl(n)) !== "TsTypeAliasDeclaration");
  const stmts = nodes(ast(fn?.body)?.stmts);
  const cases = nodes(ast(stmts[0])?.cases);
  const plain = cases.every((c) => {
    const [only, ...more] = nodes(c.consequent);
    return (
      more.length === 0 &&
      type(only) === "ReturnStatement" &&
      type(only?.argument) === "CallExpression"
    );
  });
  const inert =
    type(ast(stmts[0])?.discriminant) === "Identifier" &&
    cases.every((c) => type(c.test) === "StringLiteral") &&
    nodes(fn?.params).every((p) => type(ast(p.pat)) === "Identifier") &&
    ![...walk(body)].some((n) => n.type === "TaggedTemplateExpression" || n.value === "Bun");
  const ok =
    type(fn) === "FunctionDeclaration" &&
    types.length === 0 &&
    plain &&
    inert &&
    stmts.length === 1 &&
    type(stmts[0]) === "SwitchStatement";
  return ok ? [] : ["the file is not only exported types and one switch of return runner(...)"];
}

/** Problems in systemctl.ts source: exactly seven runner calls, one per allowed list. */
function systemctlProblems(source: string): string[] {
  const body = parseSync(source, { syntax: "typescript" }).body;
  const calls = [...walk(body)].filter((n) => n.type === "CallExpression");
  const problems = shapeProblems(nodes(body));
  problems.push(...calls.flatMap((c) => requestProblems(c, SYSTEMCTL_ARGV)));
  const lists = calls.map(listOf).sort();
  if (lists.join("|") !== [...SYSTEMCTL_ARGV].sort().join("|")) {
    problems.push(`lists are ${lists.join(" | ")}, not each allowed one once`);
  }
  return problems;
}

/** Process starts outside sessions/claude/ that name a session launcher. */
function launcherStarts(scan: SourceScan): string[] {
  return scan.files
    .filter((f) => !inClaude(f))
    .flatMap((f) =>
      scan
        .starts(f)
        .filter((s) => SESSION_LAUNCHERS.test(s) && !allowed(f, s))
        .map((s) => `${f}: ${s}`),
    );
}

/** Files outside sessions/claude/ whose strings hold a Claude launch word. */
function runtimeWords(scan: SourceScan): string[] {
  return scan.files.filter(
    (f) => !inClaude(f) && scan.strings(f).some((s) => CLAUDE_RUNTIME.test(s)),
  );
}

const ALLOWED_CLAUDE_IMPORTS = new Map<string, readonly string[]>([
  ["src/cli/eval-engineer.ts", ["../sessions/claude/eval.ts"]],
  ["src/eval/verifier.ts", ["../sessions/claude/state-paths.ts"]],
  ["src/cli/eval-roadmap.ts", ["../sessions/claude/eval.ts"]],
  ["src/cli/eval-tl.ts", ["../sessions/claude/eval.ts"]],
  [
    "src/cli/main.ts",
    [
      "../sessions/claude/reviewer.ts",
      "../sessions/claude/runner.ts",
      "../sessions/claude/slot-ports.ts",
    ],
  ],
  [
    "src/cli/doctor.ts",
    [
      "../sessions/claude/auth.ts",
      "../sessions/claude/sandbox.ts",
      "../sessions/claude/worker-probe.ts",
    ],
  ],
  ["src/cli/init.ts", ["../sessions/claude/sandbox.ts", "../sessions/claude/trust.ts"]],
  ["src/cli/machine.ts", ["../sessions/claude/sandbox.ts"]],
  // The tick wires the plan read of a standalone install, as init and doctor wire their probes.
  ["src/cli/tick.ts", ["../sessions/claude/plan.ts"]],
  // The browser capability check is the same probe that init runs.
  ["src/machines/capabilities.ts", ["../sessions/claude/sandbox.ts"]],
  ["src/cli/deps.ts", ["../sessions/claude/sandbox.ts"]],
  ["src/cli/probe.ts", ["../sessions/claude/auth.ts", "../sessions/claude/sandbox.ts"]],
  ["src/cli/sessions.ts", ["../sessions/claude/buckets.ts", "../sessions/claude/transcript.ts"]],
  [
    "src/cli/metrics.ts",
    ["../sessions/claude/transcript.ts", "../sessions/claude/usage-source.ts"],
  ],
  ["src/cli/hook.ts", ["../sessions/claude/hook-input.ts"]],
  ["src/cli/hook-messages.ts", ["../sessions/claude/hook-input.ts"]],
]);

/** Imports of sessions/claude/ from outside sessions/ that are not on the allow list. */
function claudeImports(scan: SourceScan): string[] {
  const outside = scan.files
    .filter((f) => !inSessions(f))
    .flatMap((f) =>
      scan
        .imports(f)
        .filter((s) => s.includes("sessions/claude/"))
        .filter((s) => !(ALLOWED_CLAUDE_IMPORTS.get(f) ?? []).includes(s))
        .map((s) => `${f}: ${s}`),
    );
  // Inside sessions/, only the runtime's own folder imports it.
  const inside = scan.files
    .filter((f) => inSessions(f) && !inClaude(f))
    .flatMap((f) =>
      scan
        .imports(f)
        .filter((s) => s.includes("claude/"))
        .map((s) => `${f}: ${s}`),
    );
  return [...outside, ...inside];
}

/** Each prohibited form, added on its own to the real tree, with the check that must name it. */
const PROHIBITED: { form: string; files: SourceFile[]; check: (scan: SourceScan) => string[] }[] = [
  {
    form: "tmux through an imported, renamed constant",
    files: [
      { rel: "src/core/hosts.ts", text: 'export const HOST = "tmux";' },
      {
        rel: "src/cli/x.ts",
        text: 'import { HOST as h } from "../core/hosts.ts";\nrun({ cmd: h, args: ["new"] });',
      },
    ],
    check: launcherStarts,
  },
  {
    form: "claude through an alias",
    files: [
      {
        rel: "src/sessions/x.ts",
        text: 'const RUNTIME = "claude";\nconst bin = RUNTIME;\nrun({ cmd: bin, args: ["-p"] });',
      },
    ],
    check: launcherStarts,
  },
  {
    form: "claude through a shell wrapper",
    files: [
      {
        rel: "src/cli/x.ts",
        text: 'run({ cmd: "/bin/sh", args: ["-c", "FOO=1 claude --resume s"] });',
      },
    ],
    check: launcherStarts,
  },
  {
    form: "systemd-run in a spread argv",
    files: [
      {
        rel: "src/cli/x.ts",
        text: 'const unit = ["systemd-run", "--user"];\nBun.spawn([...unit, "x"]);',
      },
    ],
    check: launcherStarts,
  },
  {
    form: "a launch flag built from parts",
    files: [
      { rel: "src/cli/x.ts", text: `const F = "--session";\nexport const flag = \`\${F}-id\`;` },
    ],
    check: runtimeWords,
  },
  {
    form: "the trust key in an imported constant",
    files: [
      { rel: "src/core/keys.ts", text: 'export const K = "hasTrust" + "DialogAccepted";' },
      { rel: "src/cli/x.ts", text: 'import { K } from "../core/keys.ts";\nconsole.log(K);' },
    ],
    check: runtimeWords,
  },
  {
    form: "a re-export of sessions/claude/",
    files: [
      { rel: "src/cli/x.ts", text: 'export { claudeLaunch } from "../sessions/claude/launch.ts";' },
    ],
    check: claudeImports,
  },
  {
    form: "a dynamic import of sessions/claude/ built from a constant",
    files: [
      {
        rel: "src/sessions/x.ts",
        text: `const DIR = "./claude/";\nawait import(\`\${DIR}runner.ts\`);`,
      },
    ],
    check: claudeImports,
  },
];

describe("session boundary", () => {
  const scan = new SourceScan(SOURCES);

  test("the scans find the Claude launch, the status call and the auth check inside sessions/claude/", () => {
    const starts = scan.files.filter(inClaude).flatMap((f) => scan.starts(f));
    expect(starts).toEqual(expect.arrayContaining(["systemd-run", "systemctl", "claude"]));
    expect(
      scan.files.filter((f) => scan.strings(f).some((s) => CLAUDE_RUNTIME.test(s))).length,
    ).toBeGreaterThan(1);
  });

  test("only the designated session launch sites name launchers; core/run.ts is the shared executor", () => {
    expect(launcherStarts(scan)).toEqual([]);
    expect(scan.starts("src/core/run.ts")).toContain("req.cmd");
  });

  test("Claude launch words and guard setup appear only in sessions/claude/", () => {
    expect(runtimeWords(scan)).toEqual([]);
  });

  test("callers reach sessions/claude/ only to wire the runner, the slot probes, the doctor checks, the hook input and the transcript audit", () => {
    expect(claudeImports(scan)).toEqual([]);
  });

  test("devd spawn starts a session only through SessionRunner", () => {
    expect(scan.calls("src/sessions/spawn.ts")).toContain("deps.runner.start");
    expect(scan.starts("src/sessions/spawn.ts").filter((s) => SESSION_LAUNCHERS.test(s))).toEqual(
      [],
    );
    expect(scan.calls("src/cli/spawn.ts")).toContain("deps.runner");
    expect(scan.imports("src/cli/spawn.ts").filter((s) => s.includes("claude"))).toEqual([]);
  });

  test("src/poll/systemctl.ts imports only node builtins, names no session launcher, and makes exactly the seven allowed requests", () => {
    expect(scan.imports(SYSTEMCTL_FILE).filter((i) => !SYSTEMCTL_IMPORTS.test(i))).toEqual([]);
    const text = readFileSync(join(REPO_ROOT, SYSTEMCTL_FILE), "utf8");
    expect(text).not.toMatch(/claude|tmux|systemd-run/);
    expect(systemctlProblems(text)).toEqual([]);
  });

  test("the request check rejects an override spread, a computed key, an extra call and a built list", () => {
    const call = (obj: string) => `return runner(${obj});`;
    const wrap = (cases: string[], extra = "") =>
      `export type T = string;\nexport function f(runner, a) {\nswitch (a) {\n${cases
        .map((c, i) => `case "${i}":\n${c}`)
        .join("\n")}\n}\n}\n${extra}`;
    const good = [
      call('{ cmd: "systemctl", args: ["--user", "daemon-reload"] }'),
      call(
        '{ cmd: "systemctl", args: ["--user", "enable", "--now", "devd-poll.timer", "devd-tick-check.timer"] }',
      ),
      call(
        '{ cmd: "systemctl", args: ["--user", "restart", "devd-poll.timer", "devd-tick-check.timer"] }',
      ),
      call(
        '{ cmd: "systemctl", args: ["--user", "disable", "--now", "devd-poll.timer", "devd-tick-check.timer"] }',
      ),
      call('{ cmd: "systemctl", args: ["--user", "enable", "devd-owner-listen.service"] }'),
      call('{ cmd: "systemctl", args: ["--user", "restart", "devd-owner-listen.service"] }'),
      call(
        '{ cmd: "systemctl", args: ["--user", "disable", "--now", "devd-owner-listen.service"] }',
      ),
    ];
    expect(systemctlProblems(wrap(good))).toEqual([]);
    const swap = (i: number, c: string) => wrap(good.map((g, j) => (j === i ? c : g)));
    const bad = [
      swap(3, call('{ cmd: "systemctl", args: ["--user", "daemon-reload"], ...override }')),
      swap(3, call('{ cmd: "systemctl", args: ["--user", "daemon-reload"], ["args"]: other }')),
      swap(3, call('{ cmd: "systemctl", args: ["--user", "enable", "--now", "x.service"] }')),
      swap(3, call('{ cmd: "systemctl", args: "--user enable x".split(" ") }')),
      swap(3, call('{ cmd: "systemctl", args }')),
      wrap([...good, good[0] ?? ""]),
      swap(3, good[0] ?? ""),
      wrap(good, "await Bun.$`cl" + "${" + '"aude"}`;'),
      wrap(good, "export const x = 1;"),
      wrap(good).replace("switch (a)", () => "switch (Bun.$`ls`)"),
      wrap(good).replace("switch (a) {", () => "const x = Bun.$`ls`;\nswitch (a) {"),
      swap(3, call('{ cmd: systemctl, args: ["--user", "disable", "--now", "devd-poll.timer"] }')),
      swap(3, call('{ cmd: "systemctl", args: ["--user disable", "--now", "devd-poll.timer"] }')),
      swap(3, call('{ cmd: "rm", args: ["--user", "disable", "--now", "devd-poll.timer"] }')),
    ];
    for (const source of bad) expect(systemctlProblems(source).length).toBeGreaterThan(0);
  });

  test("a session launcher in the poll timer file is still refused; only systemctl.ts may name systemctl", () => {
    const file = (rel: string, text: string) => new SourceScan([{ rel, text }]);
    const run = (cmd: string) => `run({ cmd: "${cmd}", args: [] });`;
    expect(launcherStarts(file(SYSTEMCTL_FILE, run("systemctl")))).toEqual([]);
    expect(launcherStarts(file("src/poll/timer.ts", run("systemctl")))).toEqual([
      "src/poll/timer.ts: systemctl",
    ]);
    for (const cmd of ["claude", "tmux", "systemd-run"]) {
      expect(launcherStarts(file("src/poll/timer.ts", run(cmd)))).toEqual([
        `src/poll/timer.ts: ${cmd}`,
      ]);
    }
  });

  test("a call written only in a comment does not count as the runner start", () => {
    const only = new SourceScan([
      { rel: "src/sessions/spawn.ts", text: "// deps.runner.start(spec)\n" },
    ]);
    expect(only.calls("src/sessions/spawn.ts")).toEqual([]);
  });

  for (const p of PROHIBITED) {
    test(`a prohibited form is caught: ${p.form}`, () => {
      const found = p.check(new SourceScan([...SOURCES, ...p.files]));
      expect(found.length).toBeGreaterThan(0);
      // Only the added files are named: the real tree stays clean.
      expect(found.filter((o) => !p.files.some((f) => o.startsWith(f.rel)))).toEqual([]);
    });
  }
});
