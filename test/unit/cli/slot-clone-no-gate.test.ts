import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { ensureSlotClone } from "../../../src/cli/machine.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig, loadRepoConfig } from "../../../src/core/config.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Out = Result<RunOutput, TransportError>;
const PATH = "/w/a";
const HQ_CONFIG = {
  lint: ["true"],
  test: ["sleep", "600"],
  test_report: ".devd/r.xml",
  default_branch: "trunk",
  setup: ["true"],
  release: { mode: "auto", authority: "em", staging_command: ["deploy", "a b"], after_commits: 5 },
};

/** A worker that keeps its files, and records every argv it was asked to run. */
function rig() {
  const home = tempDir();
  const repo = join(home, "hq-a");
  for (const d of [".git/objects", ".git/refs", ".devd"])
    mkdirSync(join(repo, d), { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/trunk\n");
  writeFileSync(
    join(repo, ".git", "config"),
    '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = file:///srv/app.git\n',
  );
  writeFileSync(join(repo, ".devd", "config.json"), JSON.stringify(HQ_CONFIG));
  mkdirSync(join(home, ".devd"));
  const configPath = join(home, ".devd", "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      claude_model: "m",
      machines: {
        hq: { slots: 4 },
        box: { slots: 1, ssh: { host: "b.net", user: "dev", key: "/k" } },
      },
      projects: { a: { repo } },
    }),
  );
  const config = loadConfig(configPath);
  if (!config.ok) throw new Error("config");
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const w: {
    argvs: string[][];
    cloned: boolean;
    steps: string;
    file: string | null;
    marker: boolean;
    writes: number;
    clones: number;
    setups: number;
    failSetup: boolean;
    cloneBrings: string | null;
  } = {
    argvs: [],
    cloned: false,
    steps: "",
    file: null,
    marker: false,
    writes: 0,
    clones: 0,
    setups: 0,
    failSetup: false,
    cloneBrings: null,
  };
  type Rule = [(argv: string[], script: string) => boolean, (stdin: string) => Out];
  const rules: Rule[] = [
    [
      (a) => a[0] === "env" && a.includes("clone"),
      () => {
        w.cloned = true;
        w.clones++;
        w.file = w.cloneBrings;
        return ran(0);
      },
    ],
    [(a) => a[0] === "git" && a.includes("rev-parse"), () => ran(w.cloned ? 0 : 128)],
    [
      (_a, s) => s.includes("bootstrap-steps.json") && s.includes("cat >"),
      (stdin) => {
        w.steps = stdin;
        return ran(0);
      },
    ],
    [(_a, s) => s.includes("bootstrap-steps.json"), () => ran(0, w.steps)],
    [
      (_a, s) => s.includes('cat > "$1.tmp"'),
      (stdin) => {
        w.file = stdin;
        w.writes++;
        return ran(0);
      },
    ],
    [(a) => a[0] === "test" && !!a[2]?.endsWith("config.json"), () => ran(w.file === null ? 1 : 0)],
    [(a) => a[0] === "test" && !!a[2]?.endsWith("setup-done"), () => ran(w.marker ? 0 : 1)],
    [(a) => a[0] === "cat", () => ran(0, w.file ?? "{}")],
    [
      (a) => a.join(" ").includes('cd "$1"'),
      () => {
        w.setups++;
        return ran(w.failSetup ? 1 : 0);
      },
    ],
    [
      (a) => a.join(" ").includes(': > "$1"'),
      () => {
        w.marker = true;
        return ran(0);
      },
    ],
  ];
  const transport: Transport = {
    async exec(_m, argv, opts): Promise<Out> {
      w.argvs.push([...argv]);
      const script = argv[0] === "sh" && argv[1] === "-c" ? (argv[2] ?? "") : "";
      const rule = rules.find(([matches]) => matches([...argv], script));
      return rule === undefined ? ran(0) : rule[1](opts.stdin ?? "");
    },
  };
  const never = (what: string) => (): never => {
    throw new Error(`no ${what}`);
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: home,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: never("verify results"),
    runner: never("runner"),
    codeHost: never("code host"),
    git: never("git"),
    readStdin: async () => "",
    version: TEST_VERSION,
    exec: async () =>
      ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "file:///srv/app.git\n",
        stderr: "",
        truncated: false,
        durationMs: 1,
      }),
    transport,
    providers: never("provider"),
    waitEnter: async () => {},
  };
  const start = () =>
    ensureSlotClone(
      transport,
      { machine: "box", project: "a", repoKey: "", path: PATH },
      config.value,
      deps,
      opened.value,
    );
  return { w, start, hqConfigPath: join(repo, ".devd", "config.json") };
}

describe("a worker slot clone gets its repo config without a gate", () => {
  test("writes HQ's whole config, release block included, and runs no repo add", async () => {
    const r = rig();
    const res = await r.start();
    expect(res.ok).toBe(true);
    expect(r.w.argvs.filter((a) => a.includes("repo") && a.includes("add"))).toEqual([]);
    const expected = loadRepoConfig(r.hqConfigPath);
    if (!expected.ok) throw new Error("hq config");
    expect(JSON.parse(r.w.file ?? "null")).toEqual(JSON.parse(JSON.stringify(expected.value)));
    expect(JSON.parse(r.w.file ?? "null")).toMatchObject(HQ_CONFIG);
    expect(JSON.parse(r.w.steps)).toContain("repo-config:a");
  });

  test("a second start writes and clones nothing again", async () => {
    const r = rig();
    expect((await r.start()).ok).toBe(true);
    const before = r.w.argvs.length;
    expect((await r.start()).ok).toBe(true);
    expect(r.w.writes).toBe(1);
    expect(r.w.clones).toBe(1);
    expect(r.w.argvs.slice(before).some((a) => a.includes("clone"))).toBe(false);
  });

  test("a start that fails at setup leaves the config, and the next start reruns setup only", async () => {
    const r = rig();
    r.w.failSetup = true;
    expect((await r.start()).ok).toBe(false);
    expect(r.w.writes).toBe(1);
    r.w.failSetup = false;
    expect((await r.start()).ok).toBe(true);
    expect(r.w.writes).toBe(1);
    expect(r.w.setups).toBe(2);
  });

  test("a config that the clone brought is replaced by HQ's", async () => {
    const r = rig();
    r.w.cloneBrings = '{"test":["stale"]}';
    expect((await r.start()).ok).toBe(true);
    expect(JSON.parse(r.w.file ?? "null").test).toEqual(["sleep", "600"]);
    expect(r.w.writes).toBe(1);
  });

  test("a seeded config that was not listed is not written again", async () => {
    const r = rig();
    expect((await r.start()).ok).toBe(true);
    r.w.steps = "";
    expect((await r.start()).ok).toBe(true);
    expect(r.w.writes).toBe(1);
  });
});
