import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { sandboxCodexVerify } from "../../../src/sessions/codex/verify-command.ts";
import * as verifySnapshot from "../../../src/sessions/codex/verify-snapshot.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("MOX-1");
const HEAD = "a".repeat(40);
const TREE = "c".repeat(40);
const BASE = "b".repeat(40);

test("a split full gate requires the trusted passing result for the submitted commit", () => {
  const { requireSystemdPass } = verifySnapshot;
  expect(requireSystemdPass).toBeFunction();
  const home = tempDir("verify-systemd-");
  const args = ["bash", "scripts/test-run.sh", "--without-systemd"];
  expect(requireSystemdPass(home, HEAD, args, false)).toBe(false);
  expect(requireSystemdPass(home, HEAD, ["bun", "test"], true)).toBe(false);
  expect(() => requireSystemdPass(home, HEAD, args, true)).toThrow("no passing result");
  const dir = join(home, "verify-systemd");
  mkdirSync(dir);
  const path = join(dir, `${HEAD}.json`);
  writeFileSync(path, JSON.stringify({ commit: BASE, status: "passed" }));
  expect(() => requireSystemdPass(home, HEAD, args, true)).toThrow("no passing result");
  writeFileSync(path, JSON.stringify({ commit: HEAD, status: "failed" }));
  expect(() => requireSystemdPass(home, HEAD, args, true)).toThrow("no passing result");
  writeFileSync(path, JSON.stringify({ commit: HEAD, status: "passed" }));
  expect(requireSystemdPass(home, HEAD, args, true)).toBe(true);
});

test("offline Linux verification uses private temporary paths and read-only Git metadata", async () => {
  const scratch = tempDir("private-verification-");
  const cwd = join(scratch, "checkout");
  const gitDir = join(cwd, ".git");
  const bwrap = join(scratch, "bwrap");
  writeFileSync(bwrap, "#!/bin/sh\n", { mode: 0o700 });
  const clock = new FakeClock(1_000);
  const fakeDeadlineMs = 1_000;
  const runPrivate = sandboxCodexVerify(
    "unused",
    scratch,
    false,
    async (request) => {
      expect(request.cmd).toBe(bwrap);
      expect(request.args).toContain("--unshare-all");
      expect(request.args?.slice(-4)).toEqual(["--chdir", cwd, "--", "true"]);
      const gitMount = request.args?.indexOf(gitDir) ?? -1;
      expect(gitMount).toBeGreaterThan(0);
      expect(request.args?.slice(gitMount - 4, gitMount - 1)).toEqual(["--bind", cwd, cwd]);
      expect(request.args?.slice(gitMount - 1, gitMount + 2)).toEqual([
        "--ro-bind",
        gitDir,
        gitDir,
      ]);
      expect(request.env?.TMPDIR).toBe(join("/", "tmp"));
      expect(request.env?.USER).toBe("devd-verifier");
      const passwdMount = request.args?.indexOf("/etc/passwd") ?? -1;
      expect(request.args?.slice(passwdMount - 2, passwdMount + 1)).toEqual([
        "--ro-bind",
        join(scratch, "identity", "passwd"),
        "/etc/passwd",
      ]);
      expect(request.env?.DEVD_TEST_RUN_REPORTS).toBe(join(scratch, "test-reports"));
      expect(request.env?.DEVD_SESSION_SECRET).toBeUndefined();
      expect(request.env?.CLAUDE_CONFIG_DIR).toBeUndefined();
      return {
        ok: true,
        value: {
          exitCode: 0,
          stdout: "",
          stderr: "",
          pid: 1,
          signal: null,
          timedOut: false,
          truncated: false,
          durationMs: 0,
        },
      };
    },
    gitDir,
    false,
    "linux",
  );
  const outcome = await runPrivate(
    {
      cmd: "true",
      cwd,
      purpose: "test",
      timeoutMs: fakeDeadlineMs,
      env: {
        PATH: scratch,
        DEVD_SESSION_SECRET: "private",
        CLAUDE_CONFIG_DIR: "/private/provider-profile",
      },
    },
    { clock, logger: new MemoryLogger(clock) },
  );
  expect(outcome.ok).toBe(true);
});

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

const stream = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });

function gitAnswer(args: readonly string[], root: string): string {
  if (args[0] === "merge-base") return BASE;
  if (args[0] === "cat-file") return "blob";
  if (args[0] !== "rev-parse") return "";
  if (args.includes("--show-toplevel")) return root;
  if (args.includes("--git-common-dir")) return join(root, ".git");
  if (args.includes("--quiet")) return "";
  if (args.includes("HEAD^{tree}")) return args.includes("HEAD") ? `${HEAD}\n${TREE}` : TREE;
  return HEAD;
}

/** Bun.spawn stub: git answers; every other command is recorded and exits as `codes` says. */
function fakeSpawn(root: string, ran: string[], codes: Record<string, number>) {
  Reflect.set(Bun, "spawn", (argv: string[]) => {
    const [cmd = "", ...args] = argv;
    if (cmd !== "git") ran.push(argv.join(" "));
    const code = codes[cmd] ?? 0;
    return {
      pid: 2_147_483_646,
      stdout: stream(cmd === "git" ? gitAnswer(args, root) : ""),
      stderr: stream(""),
      exited: Promise.resolve(code),
      exitCode: code,
      signalCode: null,
      kill: () => {},
    };
  });
}

async function run(opts: {
  setup?: string[];
  lock?: boolean;
  codes?: Record<string, number>;
  sandbox?: boolean;
}) {
  const root = tempDir("setup-before-lint-");
  const home = tempDir("setup-before-lint-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  // The spawn already installed once: the marker must not stop the install of a verify.
  writeFileSync(join(root, ".devd", "setup-done"), "");
  if (opts.lock === true) writeFileSync(join(root, "bun.lock"), "");
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      build_only: ["stub-build"],
      ...(opts.setup === undefined ? {} : { setup: opts.setup }),
    }),
  );
  const ran: string[] = [];
  const clock = new FakeClock(1_000);
  fakeSpawn(root, ran, opts.codes ?? {});
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const { verifyCard } = await import("../../../src/verify/verify.ts");
  try {
    const outcome = await verifyCard(
      { card: CARD, cwd: root },
      {
        clock,
        logger: new MemoryLogger(clock),
        env: {
          DEVD_SESSION_SECRET: "private",
          HOME: home,
          XDG_CONFIG_HOME: join(home, "config"),
        },
        ...(opts.sandbox === true
          ? {
              execRepo: sandboxCodexVerify(
                "stub-codex",
                join(root, "scratch"),
                false,
                async (request) => {
                  expect(request.env?.DEVD_SESSION_SECRET).toBeUndefined();
                  expect(request.env?.HOME).toBe(join(root, "scratch"));
                  expect(request.env?.XDG_CONFIG_HOME).toBeUndefined();
                  const profile = request.args?.find((arg) => arg.includes(".filesystem="));
                  expect(profile).toContain('":workspace_roots"="write"');
                  expect(profile).not.toContain('"/"="read"');
                  ran.push([request.cmd, ...(request.args ?? [])].slice(-3).join(" "));
                  return {
                    ok: true,
                    value: {
                      exitCode: 0,
                      stdout: "",
                      stderr: "",
                      pid: 1,
                      signal: null,
                      timedOut: false,
                      truncated: false,
                      durationMs: 0,
                    },
                  };
                },
              ),
            }
          : {}),
        store: store.value,
        lockDir: join(home, "locks"),
        notice: () => {},
      },
    );
    return { outcome, ran, stored: store.value.getVerification(CARD, BASE, TREE, "static") };
  } finally {
    store.value.close();
  }
}

test("verify runs the configured setup command before lint in a worktree set up earlier", async () => {
  const r = await run({ setup: ["stub-setup", "--frozen"] });
  expect(r.ran).toEqual(["stub-setup --frozen", "stub-lint", "stub-build"]);
  expect(r.outcome.error).toBeNull();
  expect(r.stored?.passed).toBe(true);
});

test("remote verification wraps repo commands while trusted Git and result storage still run", async () => {
  const r = await run({ setup: ["stub-setup", "--frozen"], sandbox: true });
  expect(r.ran).toHaveLength(3);
  expect(r.ran[0]).toBe("-- stub-setup --frozen");
  expect(r.ran[1]).toEndWith("-- stub-lint");
  expect(r.ran[2]).toEndWith("-- stub-build");
  expect(r.stored?.passed).toBe(true);
});

test("without a setup command, a bun.lock makes verify run bun install first", async () => {
  const r = await run({ lock: true });
  expect(r.ran).toEqual(["bun install --frozen-lockfile", "stub-lint", "stub-build"]);
});

test("without a setup command and a bun.lock, verify installs nothing", async () => {
  const r = await run({});
  expect(r.ran).toEqual(["stub-lint", "stub-build"]);
});

test("a setup command that fails gives a failing record and runs no lint", async () => {
  const r = await run({ setup: ["stub-setup"], codes: { "stub-setup": 3 } });
  expect(r.ran).toEqual(["stub-setup"]);
  expect(r.outcome.result?.passed).toBe(false);
  expect(r.outcome.result?.detail).toContain("the setup command exited with code 3");
  expect(r.stored?.passed).toBe(false);
});

test("isolates the provisioned Bun dependency cache from verifier writes", async () => {
  const snapshot = await import("../../../src/sessions/codex/verify-snapshot.ts").catch(() => null);
  expect(snapshot).not.toBeNull();
  if (snapshot === null) return;
  const source = tempDir("verify-bun-cache-");
  const scratch = tempDir("verify-bun-scratch-");
  writeFileSync(join(source, "package"), "trusted cache");
  snapshot.stageCodexVerifyBunCache(source, scratch);
  const staged = join(scratch, ".bun", "install", "cache", "package");
  expect(readFileSync(staged, "utf8")).toBe("trusted cache");
  writeFileSync(staged, "verifier cache");
  expect(readFileSync(join(source, "package"), "utf8")).toBe("trusted cache");
});
