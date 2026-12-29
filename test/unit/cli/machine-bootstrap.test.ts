import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Result } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import type { TransportCall } from "../../helpers/fake-transport.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PUB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWorkerPublicHalfOnly devd-hq\n";
const WITH_BIN = 'PATH="$HOME/.local/bin:$PATH"; exec "$@"';
const SENTINEL = "SENTINEL-credential-text-7f3a";
const INSTALL_LINES =
  "install git: sudo apt-get install -y git\ninstall tmux: sudo apt-get install -y tmux\n";

type Out = Result<RunOutput, TransportError>;

type Worker = {
  version: string | null;
  reachable: boolean;
  initCode: number;
  /** What `devd init` prints on exit 10; default: git and tmux install lines. */
  initOut?: string;
  /** The `claude auth status` exit codes, in order; the last repeats. */
  auth: number[];
  hasKey: boolean;
  config: string | null;
  installs: number;
  /** The version each install call asked for. */
  installedAs: string[];
  keygens: number;
  configWrites: number;
  order: string[];
  steps: string | null;
};

/** A worker that keeps its state: what it was told to do shows in the next answer. */
function worker(over: Partial<Worker> = {}) {
  const w: Worker = {
    version: null,
    reachable: true,
    initCode: 0,
    auth: [0],
    hasKey: false,
    config: null,
    installs: 0,
    installedAs: [],
    keygens: 0,
    configWrites: 0,
    order: [],
    steps: null,
    ...over,
  };
  let authCalls = 0;
  const calls: TransportCall[] = [];
  const step = (name: string) => w.order.push(name);
  type Rule = [
    (argv: readonly string[], script: string) => boolean,
    (stdin: string | undefined, argv: readonly string[]) => Out,
  ];
  const rules: Rule[] = [
    [
      (_a, s) => s.includes("bootstrap-steps.json") && s.includes("cat >"),
      (stdin) => {
        w.steps = stdin ?? "";
        return ran(0);
      },
    ],
    [(_a, s) => s.includes("bootstrap-steps.json"), () => ran(0, w.steps ?? "")],
    [(_a, s) => s === WITH_BIN && _a.includes("--version"), () => ran(0, `${w.version ?? ""}\n`)],
    [
      (a) => a[0] === "timeout",
      () => {
        step("probe");
        return ran(w.reachable ? 0 : 1);
      },
    ],
    [
      (a) => a[0] === "devd" && a[1] === "--version",
      () => (w.version === null ? ran(127) : ran(0, `${w.version}\n`)),
    ],
    [(a) => a[0] === "gh", () => ran(1)],
    [
      (a) => a[0] === "env" && a.includes("bash"),
      (_stdin, argv) => {
        step("install");
        w.installs++;
        w.installedAs.push(argv.at(-1) ?? "");
        w.version = argv.at(-1) ?? null;
        return ran(0);
      },
    ],
    [
      (a) => a.includes("init"),
      () => {
        step("init");
        return ran(
          w.initCode,
          w.initCode === 10 ? (w.initOut ?? INSTALL_LINES) : "git: installed\n",
        );
      },
    ],
    // The return-path check: the worker's key reaches HQ's gate once the key exists.
    [(_a, s) => s.includes("ConnectTimeout"), () => ran(w.hasKey ? 0 : 1)],
    [(_a, s) => s.startsWith("test -f"), () => ran(w.hasKey ? 0 : 1)],
    [
      (_a, s) => s.includes("ssh-keygen"),
      () => {
        step("keygen");
        w.keygens++;
        w.hasKey = true;
        return ran(0);
      },
    ],
    [(_a, s) => s.includes("hq_ed25519.pub"), () => ran(0, PUB)],
    [(_a, s) => s.includes('cat "$f"'), () => ran(0, `/home/dev\n${w.config ?? ""}`)],
    [
      (_a, s) => s.includes('cat > "$t"'),
      (stdin) => {
        step("config-write");
        w.configWrites++;
        w.config = stdin ?? "";
        return ran(0);
      },
    ],
    [
      (_a, s) => s.includes("claude auth status"),
      () => {
        step("auth");
        return ran(w.auth[Math.min(authCalls++, w.auth.length - 1)] ?? 1);
      },
    ],
  ];
  const answer = (argv: readonly string[], stdin: string | undefined): Out => {
    const script = argv[0] === "sh" && argv[1] === "-c" ? (argv[2] ?? "") : "";
    const rule = rules.find(([matches]) => matches(argv, script));
    return rule === undefined
      ? ran(127, "", `unexpected: ${argv.join(" ")}`)
      : rule[1](stdin, argv);
  };
  const transport: Transport = {
    async exec(machine, argv, opts) {
      calls.push({ machine, argv, opts });
      return answer(argv, opts.stdin);
    },
  };
  return { w, transport, calls };
}

function rig(stub = worker(), enters: { n: number } = { n: 0 }) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "m",
      machines: {
        hq: { slots: 4 },
        box: { slots: 1, ssh: { host: "box.net", user: "dev", key: "/k/box", port: 2222 } },
      },
    }),
  );
  let out = "";
  let err = "";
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
    transport: stub.transport,
    providers: never("provider"),
    waitEnter: async () => {
      enters.n++;
    },
  };
  const run = async (args: string[]) => {
    const mod = await import("../../../src/cli/machine.ts").catch(() => null);
    expect(mod?.machineCommand).toBeDefined();
    return (mod?.machineCommand ?? (async () => -1))(args, deps);
  };
  const keys = join(home, ".ssh", "authorized_keys");
  const bootstrap = (...more: string[]) =>
    run(["bootstrap", "box", "--hq-host", "hq.example", "--hq-port", "2200", ...more]);
  return {
    home,
    run,
    bootstrap,
    out: () => out,
    err: () => err,
    keys,
    keysText: () => (existsSync(keys) ? readFileSync(keys, "utf8") : ""),
    enters,
    stub,
  };
}

describe("devd machine bootstrap", () => {
  test("probes HQ, installs once at HQ's version, runs init; a rerun changes nothing", async () => {
    const r = rig();
    expect(await r.bootstrap()).toBe(0);
    expect(r.stub.w.order.slice(0, 3)).toEqual(["probe", "install", "init"]);
    expect(r.stub.w.installs).toBe(1);
    expect(r.stub.w.installedAs).toEqual([TEST_VERSION]);
    expect(r.stub.w.version).toBe(TEST_VERSION);
    const first = r.out();
    const keys = r.keysText();
    const config = r.stub.w.config;
    const writes = r.stub.w.configWrites;
    expect(JSON.parse(config ?? "{}").hq).toEqual({
      host: "hq.example",
      user: "hquser",
      key: "/home/dev/.devd/hq_ed25519",
      port: 2200,
    });
    expect(await r.bootstrap()).toBe(0);
    expect(r.stub.w.installs).toBe(1);
    expect(r.stub.w.keygens).toBe(1);
    expect(r.stub.w.configWrites).toBe(writes);
    expect(r.stub.w.config).toBe(config);
    expect(r.keysText()).toBe(keys);
    // A rerun skips the steps whose checks hold and says so.
    const skipped = (n: string) => `${n} (skipped: check holds)`;
    expect(r.out()).toBe(
      first +
        first
          .replace("return key: authorized on HQ", skipped("return key: authorized on HQ"))
          .replace("claude login: logged in", skipped("claude login: logged in")),
    );
  });

  test("a rerun rewrites an old gate script even when the return path check holds", async () => {
    const r = rig();
    expect(await r.bootstrap()).toBe(0);
    const gatePath = join(r.home, ".devd", "hq-gate.sh");
    const current = readFileSync(gatePath, "utf8");
    writeFileSync(gatePath, "#!/bin/sh\n# an older gate\nexit 126\n");
    const keys = r.keysText();
    expect(await r.bootstrap()).toBe(0);
    expect(readFileSync(gatePath, "utf8")).toBe(current);
    // The key line did not change, and the key was not made again.
    expect(r.keysText()).toBe(keys);
    expect(r.stub.w.keygens).toBe(1);
  });

  test("refuses an alias that is unlisted or has no ssh before any ssh call", async () => {
    const r = rig();
    expect(await r.run(["bootstrap", "nope"])).not.toBe(0);
    expect(await r.run(["bootstrap", "hq"])).not.toBe(0);
    expect(r.stub.calls).toHaveLength(0);
  });

  test("init exit 10 refuses with the worker's install commands and writes nothing", async () => {
    const r = rig(worker({ initCode: 10 }));
    expect(await r.bootstrap()).not.toBe(0);
    expect(r.err()).toContain("install git: sudo apt-get install -y git");
    expect(r.stub.w.keygens).toBe(0);
    expect(r.stub.w.configWrites).toBe(0);
    expect(r.keysText()).toBe("");
  });

  test("a rerun's tools check holds the sandbox tools; a worker without bwrap refuses with its line", async () => {
    const r = rig();
    expect(await r.bootstrap()).toBe(0);
    expect(await r.bootstrap()).toBe(0);
    const checks = r.stub.calls
      .filter((c) => c.argv[0] === "sh" && (c.argv[2] ?? "").includes("tmux -V"))
      .map((c) => c.argv[2] ?? "");
    expect(checks).toHaveLength(1);
    // A failing tool check must end the script before the sandbox lines can exit 0.
    expect(checks[0]).toContain("tmux -V >/dev/null 2>&1 || exit 1;");
    for (const want of [
      "command -v bwrap",
      "command -v socat",
      "command -v srt",
      "bwrap --ro-bind / / true",
    ])
      expect(checks[0]).toContain(want);

    const line = "install sandbox bwrap: sudo apt-get install -y bubblewrap";
    const bad = rig(worker({ initCode: 10, initOut: `${line}\n` }));
    expect(await bad.bootstrap()).not.toBe(0);
    expect(bad.err()).toContain(line);
  });

  test("init exit 11 goes on to the login step", async () => {
    const r = rig(worker({ initCode: 11, auth: [0] }));
    expect(await r.bootstrap()).toBe(0);
    expect(r.stub.w.order).toContain("auth");
  });

  test("an HQ port the worker cannot reach refuses, and no write command runs", async () => {
    const r = rig(worker({ reachable: false }));
    expect(await r.bootstrap()).not.toBe(0);
    expect(r.err()).toContain("HQ ssh port not reachable from the worker");
    expect(r.stub.calls).toHaveLength(1);
    expect(r.stub.w.installs + r.stub.w.keygens + r.stub.w.configWrites).toBe(0);
    expect(r.keysText()).toBe("");
  });

  test("the key is made on the worker; HQ keeps a command= line with the public half only", async () => {
    const r = rig();
    expect(await r.bootstrap()).toBe(0);
    expect(r.stub.w.keygens).toBe(1);
    const lines = r.keysText().trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.startsWith("command=")).toBe(true);
    expect(lines[0]).toContain("AAAAC3NzaC1lZDI1NTE5AAAAIWorkerPublicHalfOnly");
    expect(lines[0]).not.toContain("PRIVATE");
    const gate = readFileSync(join(r.home, ".devd", "hq-gate.sh"), "utf8");
    expect(gate).toContain("SSH_ORIGINAL_COMMAND");
    // Nothing named a key file of HQ's: the ssh key of the machine entry is only an ssh argument.
    expect(r.stub.calls.some((c) => c.argv.join(" ").includes("/k/box"))).toBe(false);
    expect(r.stub.calls.every((c) => c.machine === "box")).toBe(true);
  });

  test("a logged-out claude prints the login command once, waits for Enter and passes", async () => {
    const r = rig(worker({ auth: [1, 0] }));
    expect(await r.bootstrap()).toBe(0);
    expect(r.enters.n).toBe(1);
    expect(r.out().split("claude auth login").length - 1).toBe(1);
  });

  test("a claude still logged out after Enter exits 11 and prints the command once", async () => {
    const r = rig(worker({ auth: [1] }));
    expect(await r.bootstrap()).toBe(11);
    expect(r.out().split("claude auth login").length - 1).toBe(1);
  });

  test("no command names a path under ~/.claude and a planted credential never shows", async () => {
    const r = rig(worker({ auth: [1, 0] }));
    mkdirSync(join(r.home, ".claude"));
    writeFileSync(join(r.home, ".claude", ".credentials.json"), SENTINEL);
    expect(await r.bootstrap()).toBe(0);
    for (const c of r.stub.calls) expect(c.argv.join(" ")).not.toContain(".claude");
    expect(r.out() + r.err()).not.toContain(SENTINEL);
  });

  test("a key already on HQ without the restriction is replaced by the restricted line", async () => {
    const r = rig();
    mkdirSync(join(r.home, ".ssh"));
    writeFileSync(
      r.keys,
      "ssh-rsa AAAAother keep-me\nssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWorkerPublicHalfOnly open\n",
    );
    expect(await r.bootstrap()).toBe(0);
    const lines = r.keysText().trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("ssh-rsa AAAAother keep-me");
    expect(lines[1]?.startsWith("command=")).toBe(true);
    expect(r.keysText()).not.toContain(" open");
  });
});
