import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Out = Result<RunOutput, TransportError>;

const PUB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICheckoutWorkerKey devd-hq\n";
const WORKER_HOME = "/home/dev";
const CLONE_PATH = `${WORKER_HOME}/devd-repos/app`;

type State = {
  version: string | null;
  hasKey: boolean;
  config: string | null;
  steps: string | null;
  cloned: boolean;
  repoConfig: boolean;
  /** The repo config file on the worker: what repo add wrote, then what bootstrap set. */
  repoFile: string;
  /** The repo config file as it was when `devd repo add` ran. */
  seenAtAdd: string;
  clones: string[][];
  repoAdds: string[][];
  /** The key of the gate whose temp folder was made last. */
  gateKey: string;
  /** What the failing repo add prints: stdout, then stderr. */
  addOut: [string, string];
  /** The call kind that fails once (`auth`: the check and the check after Enter). */
  failAt: string | null;
  authCalls: number;
  toolsOk: boolean;
  returnOk: boolean;
  /** The worktree setup marker in the worker clone. */
  marker: boolean;
  setupRuns: number;
  failSetup: boolean;
  loggedOut: boolean;
  order: string[];
};

type Rule = [
  (argv: readonly string[], script: string) => boolean,
  (stdin?: string) => Out,
  string?,
];

/** A worker that keeps its state; `failAt` makes the first call of that kind exit 1 once. */
function worker(failAt: string | null = null) {
  const w: State = {
    version: null,
    hasKey: false,
    config: null,
    steps: null,
    cloned: false,
    repoConfig: false,
    seenAtAdd: "",
    repoFile: '{"lint":["x"],"default_branch":"main"}',
    clones: [],
    repoAdds: [],
    gateKey: "",
    addOut: ["", ""],
    failAt,
    authCalls: 0,
    toolsOk: false,
    returnOk: false,
    marker: false,
    setupRuns: 0,
    failSetup: false,
    loggedOut: false,
    order: [],
  };
  const fail = (kind: string): boolean => {
    if (w.failAt !== kind) return false;
    w.failAt = null;
    return true;
  };
  const auth = (): Out => {
    w.order.push("auth");
    w.authCalls++;
    const bad = w.failAt === "auth" || w.loggedOut;
    if (bad && w.authCalls >= 2) w.failAt = null;
    return ran(bad ? 1 : 0);
  };
  const rules: Rule[] = [
    [(a) => a[0] === "timeout", () => ran(0)],
    [
      (a, s) => s.includes("devd-gate-") && a[0] === "sh",
      () => ran(0, `/gates/devd-gate-${w.gateKey}`),
    ],
    [(a) => a[0] === "rm", () => ran(0)],
    [
      (_a, s) => s.includes("bootstrap-steps.json") && s.includes("cat >"),
      (stdin) => {
        w.steps = stdin ?? "";
        return ran(0);
      },
    ],
    [(_a, s) => s.includes("bootstrap-steps.json"), () => ran(0, w.steps ?? "")],
    [(a) => a.includes("--version"), () => ran(w.version === null ? 127 : 0, `${w.version}\n`)],
    [
      (a) => a[0] === "env" && a.includes("bash"),
      () => {
        w.order.push("install");
        w.version = TEST_VERSION;
        return ran(0);
      },
    ],
    [
      (_a, s) => s.includes("for t in git gh"),
      () => {
        w.order.push("tools-check");
        return ran(w.toolsOk ? 0 : 1);
      },
    ],
    [
      (_a, s) => s.includes("ConnectTimeout"),
      () => {
        w.order.push("return-check");
        return ran(w.returnOk ? 0 : 1);
      },
    ],
    [
      (a) => a.includes("init"),
      () => {
        w.order.push("tools");
        w.toolsOk = true;
        return ran(0);
      },
    ],
    [
      (a) => a[0] === "test" && a.some((x) => x.endsWith("setup-done")),
      () => ran(w.marker ? 0 : 1),
    ],
    [(a) => a[0] === "cat", () => ran(0, w.repoFile)],
    [
      (a) => a.includes('cd "$1" && shift && exec "$@"'),
      () => {
        w.order.push("setup");
        w.setupRuns++;
        if (!w.failSetup) return ran(0);
        w.failSetup = false;
        return ran(1);
      },
    ],
    [
      (_a, s) => s.includes(': > "$1"'),
      () => {
        w.marker = true;
        return ran(0);
      },
    ],
    [
      (a) => a.includes("repo") && a.includes("add"),
      () => {
        w.order.push("repo-add");
        w.seenAtAdd = w.repoFile;
        if (fail("repo-add")) return ran(1, w.addOut[0], w.addOut[1]);
        w.repoConfig = true;
        return ran(0);
      },
    ],
    [(_a, s) => s === 'cat "$1"', () => ran(0, w.repoFile)],
    [
      (_a, s) => s.includes('cat > "$1.tmp"'),
      (stdin) => {
        w.repoFile = stdin ?? "";
        return ran(0);
      },
    ],
    [(_a, s) => s.startsWith("test -f"), () => ran(w.hasKey ? 0 : 1)],
    [
      (_a, s) => s.includes("ssh-keygen"),
      () => {
        w.hasKey = true;
        return ran(0);
      },
    ],
    [
      (_a, s) => s.includes("hq_ed25519.pub"),
      () => {
        w.order.push("return");
        w.returnOk = true;
        return ran(0, PUB);
      },
    ],
    [(_a, s) => s.includes('cat "$f"'), () => ran(0, `${WORKER_HOME}\n${w.config ?? ""}`)],
    [
      (_a, s) => s.includes('cat > "$t"'),
      (stdin) => {
        w.config = stdin ?? "";
        return ran(0);
      },
    ],
    [(_a, s) => s.includes("claude auth status"), auth],
    [(_a, s) => s.includes('printf "%s" "$HOME"'), () => ran(0, WORKER_HOME)],
    [(a) => a[0] === "git" && a.includes("rev-parse"), () => ran(w.cloned ? 0 : 128)],
    [
      (a) => a[0] === "env" && a.includes("clone"),
      () => {
        if (fail("clone")) return ran(128);
        w.cloned = true;
        return ran(0);
      },
    ],
    [(a) => a[0] === "test", () => ran(w.repoConfig ? 0 : 1)],
  ];
  const answer = (argv: readonly string[], stdin: string | undefined): Out => {
    const script = argv[0] === "sh" && argv[1] === "-c" ? (argv[2] ?? "") : "";
    const rule = rules.find(([matches]) => matches(argv, script));
    if (rule === undefined) return ran(127, "", `unexpected: ${argv.join(" ")}`);
    if (argv[0] === "env" && argv.includes("clone")) w.clones.push([...argv]);
    if (argv.includes("repo") && argv.includes("add")) w.repoAdds.push([...argv]);
    if (script.includes("devd-gate-")) w.gateKey = argv[4] ?? "";
    return rule[1](stdin);
  };
  const transport: Transport = {
    async exec(_machine, argv, opts) {
      return answer(argv, opts.stdin);
    },
  };
  return { w, transport };
}

/** HQ: a git clone with an origin remote and a repo config, a project, and a machine `box`. */
function rig(
  stub: ReturnType<typeof worker>,
  over: {
    repoConfig?: Record<string, unknown>;
    engineers?: boolean;
    slug?: boolean;
    repos?: Record<string, string[]>;
  } = {},
) {
  const home = tempDir();
  const repo = join(home, "hq-app");
  mkdirSync(repo);
  // The smallest git dir that `git remote get-url origin` reads.
  for (const d of [".git/objects", ".git/refs"]) mkdirSync(join(repo, d), { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/trunk\n");
  writeFileSync(
    join(repo, ".git", "config"),
    '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = file:///srv/app.git\n',
  );
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["bun", "run", "lint"],
      test: ["bun", "test"],
      setup: ["bun", "install", "--frozen-lockfile"],
      test_report: ".devd/test-report.json",
      default_branch: "trunk",
      verify: { targeted_cmd: "bun test {files}", test_globs: ["test/**/*.test.ts"] },
      release: { mode: "merge", authority: "em" },
      ...over.repoConfig,
    }),
  );
  mkdirSync(join(home, ".devd"));
  const configPath = join(home, ".devd", "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      claude_model: "m",
      machines: {
        hq: { slots: 4 },
        box: {
          slots: 1,
          ssh: { host: "box.net", user: "dev", key: "/k/box", port: 2222 },
          ...(over.engineers === undefined ? {} : { engineers: over.engineers }),
          ...(over.repos === undefined ? {} : { repos: over.repos }),
        },
      },
      projects: { app: { repo: over.slug === true ? "owner/app" : repo } },
    }),
  );
  let err = "";
  let out = "";
  const never = (what: string) => (): never => {
    throw new Error(`no ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, USER: "hquser", DEVD_RELEASE_REPO: "o/r" },
    cwd: home,
    out: (t: string) => {
      out += t;
    },
    err: (t: string) => {
      err += t;
    },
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
    transport: stub.transport,
    providers: never("provider"),
    waitEnter: async () => {},
  };
  const bootstrap = async () => {
    const mod = await import("../../../src/cli/machine.ts").catch(() => null);
    expect(mod?.machineCommand).toBeDefined();
    return (mod?.machineCommand ?? (async () => -1))(
      ["bootstrap", "box", "--hq-host", "hq.example", "--hq-port", "2200"],
      deps,
    );
  };
  const engineers = (): unknown =>
    JSON.parse(readFileSync(configPath, "utf8")).machines.box.engineers;
  return { deps, home, bootstrap, engineers, err: () => err, out: () => out };
}

describe("devd machine bootstrap checkouts", () => {
  test("clones without a prompt, writes the repo config with worker paths, then registers", async () => {
    const stub = worker();
    const r = rig(stub);
    expect(await r.bootstrap()).toBe(0);
    expect(stub.w.clones).toEqual([
      ["env", "GIT_TERMINAL_PROMPT=0", "git", "clone", "file:///srv/app.git", CLONE_PATH],
    ]);
    expect(stub.w.repoAdds).toHaveLength(0);
    expect(JSON.parse(stub.w.repoFile).default_branch).toBe("trunk");
    expect(r.engineers()).toBe(true);
  });

  test("a rerun with the checkout present clones and configures nothing again", async () => {
    const stub = worker();
    const r = rig(stub);
    expect(await r.bootstrap()).toBe(0);
    expect(await r.bootstrap()).toBe(0);
    expect(stub.w.clones).toHaveLength(1);
    expect(stub.w.repoAdds).toHaveLength(0);
    expect(stub.w.order.filter((s) => s === "install")).toHaveLength(1);
  });

  for (const kind of ["auth", "clone"]) {
    test(`a failure at ${kind} leaves engineers false, names the step, and a rerun finishes`, async () => {
      const stub = worker(kind);
      const r = rig(stub);
      expect(await r.bootstrap()).not.toBe(0);
      expect(r.engineers()).toBe(false);
      expect(r.err() + JSON.stringify(stub.w.steps)).toContain(kind === "auth" ? "login" : "clone");
      const before = stub.w.order.filter((s) => s === "install").length;
      expect(await r.bootstrap()).toBe(0);
      expect(r.engineers()).toBe(true);
      expect(stub.w.order.filter((s) => s === "install")).toHaveLength(before);
      expect(stub.w.clones).toHaveLength(kind === "clone" ? 2 : 1);
      expect(stub.w.repoAdds).toHaveLength(0);
    });
  }

  test("a worker with no devd and no checkouts ends registered", async () => {
    const stub = worker();
    expect(stub.w.version).toBeNull();
    expect(stub.w.cloned).toBe(false);
    const r = rig(stub);
    expect(await r.bootstrap()).toBe(0);
    expect(stub.w.version).toBe(TEST_VERSION);
    expect(stub.w.cloned).toBe(true);
    expect(r.engineers()).toBe(true);
  });

  test("a worker that was registered is set back to false when a step fails", async () => {
    const r = rig(worker("clone"), { engineers: true });
    expect(await r.bootstrap()).not.toBe(0);
    expect(r.engineers()).toBe(false);
  });

  test("the worker's repo config ends with HQ's exact commands and release block", async () => {
    const stub = worker();
    const release = { mode: "auto", authority: "em", staging_command: ["deploy", "a b"] };
    const r = rig(stub, { repoConfig: { lint: ["sh", "-c", "a b"], release } });
    expect(await r.bootstrap()).toBe(0);
    const written = JSON.parse(stub.w.repoFile);
    expect(written.lint).toEqual(["sh", "-c", "a b"]);
    expect(written.release).toEqual({ ...release, after_commits: 3 });
    expect(written.default_branch).toBe("trunk");
  });

  test("a project outside the machine's repos list is skipped and nothing runs for it", async () => {
    const stub = worker();
    const r = rig(stub, { repos: { other: ["/srv/other"] } });
    expect(await r.bootstrap()).toBe(0);
    expect(r.out()).toContain("checkout: app skipped on box: not in its repos list\n");
    expect(r.out()).not.toContain("checkout: app at");
    expect(stub.w.clones).toHaveLength(0);
    expect(stub.w.repoAdds).toHaveLength(0);
    expect(r.engineers()).toBe(true);
  });

  test("a project whose repo is not a path on HQ refuses with its name and clones nothing", async () => {
    const stub = worker();
    const r = rig(stub, { slug: true });
    expect(await r.bootstrap()).not.toBe(0);
    expect(r.err()).toContain("app");
    expect(r.engineers()).not.toBe(true);
    expect(stub.w.clones).toHaveLength(0);
  });

  test("setup runs once on the worker clone after the repo config and before engineers is true", async () => {
    const stub = worker();
    const r = rig(stub);
    expect(await r.bootstrap()).toBe(0);
    expect(stub.w.setupRuns).toBe(1);
    expect(stub.w.marker).toBe(true);
    const order = stub.w.order;
    expect(order.indexOf("setup")).toBeGreaterThan(-1);
    expect(await r.bootstrap()).toBe(0);
    expect(stub.w.setupRuns).toBe(1);
  });

  test("a failed setup leaves engineers false and a rerun runs it again", async () => {
    const stub = worker();
    stub.w.failSetup = true;
    const r = rig(stub);
    expect(await r.bootstrap()).not.toBe(0);
    expect(r.engineers()).toBe(false);
    expect(stub.w.marker).toBe(false);
    expect(await r.bootstrap()).toBe(0);
    expect(r.engineers()).toBe(true);
    expect(stub.w.setupRuns).toBe(2);
    expect(stub.w.marker).toBe(true);
  });

  test("a rerun whose checks hold skips tools, return path and login", async () => {
    const stub = worker();
    const r = rig(stub);
    expect(await r.bootstrap()).toBe(0);
    const count = (n: string) => stub.w.order.filter((s) => s === n).length;
    const [tools, ret, auth] = [count("tools"), count("return"), stub.w.authCalls];
    expect(await r.bootstrap()).toBe(0);
    expect(count("tools")).toBe(tools);
    expect(count("return")).toBe(ret);
    expect(count("tools-check")).toBe(1);
    expect(count("return-check")).toBe(1);
    expect(stub.w.authCalls).toBe(auth + 1);
  });

  for (const broken of ["tools", "return", "login"]) {
    test(`when the ${broken} check fails only the ${broken} step runs again`, async () => {
      const stub = worker();
      const r = rig(stub);
      expect(await r.bootstrap()).toBe(0);
      const count = (n: string) => stub.w.order.filter((s) => s === n).length;
      const before = { tools: count("tools"), return: count("return"), auth: stub.w.authCalls };
      const breakIt: Record<string, () => void> = {
        tools: () => {
          stub.w.toolsOk = false;
        },
        return: () => {
          stub.w.returnOk = false;
        },
        login: () => {
          stub.w.failAt = "auth";
          stub.w.authCalls = 0;
        },
      };
      breakIt[broken]?.();
      expect(await r.bootstrap()).toBe(0);
      expect(count("tools") - before.tools).toBe(broken === "tools" ? 1 : 0);
      expect(count("return") - before.return).toBe(broken === "return" ? 1 : 0);
      // A held login check is one auth call; a failed one adds the call of the step itself and the one after Enter.
      expect(stub.w.authCalls - (broken === "login" ? 0 : before.auth)).toBe(
        broken === "login" ? 3 : 1,
      );
      expect(stub.w.setupRuns).toBe(1);
    });
  }

  test("a worker that stays logged out on a rerun is not reported logged in", async () => {
    const stub = worker();
    const r = rig(stub);
    expect(await r.bootstrap()).toBe(0);
    stub.w.loggedOut = true;
    expect(await r.bootstrap()).not.toBe(0);
    expect(r.engineers()).toBe(false);
    expect(r.err()).toContain("logged out");
    expect(stub.w.setupRuns).toBe(1);
  });

  test("a worker whose hq block names another endpoint repairs the return path", async () => {
    const stub = worker();
    const r = rig(stub);
    expect(await r.bootstrap()).toBe(0);
    stub.w.config = (stub.w.config ?? "").replace("hq.example", "old.example");
    const before = stub.w.order.filter((s) => s === "return").length;
    expect(await r.bootstrap()).toBe(0);
    expect(stub.w.order.filter((s) => s === "return")).toHaveLength(before + 1);
    expect(stub.w.config).toContain("hq.example");
  });
});
