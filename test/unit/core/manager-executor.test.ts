import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type ExecutorDeps, executeManagerCommands } from "../../../src/core/manager-executor.ts";
import { tempDir } from "../../helpers/tmp.ts";

function fixture(commands: unknown) {
  const manager = tempDir();
  const checkout = tempDir();
  const save = (value: unknown) =>
    writeFileSync(
      join(manager, "config.json"),
      JSON.stringify({ projects: { p: { repo: "/r/x", verification_commands: value } } }),
    );
  save(commands);
  return { manager, checkout, save };
}
const cmd = (name = "/usr/bin/true", args: string[] = [], timeout_ms = 100) => ({
  argv: [name, ...args],
  timeout_ms,
});
function stream(chunks: Uint8Array[], consumed?: (n: number) => void): ReadableStream<Uint8Array> {
  return new ReadableStream(
    {
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk) {
          consumed?.(chunk.byteLength);
          controller.enqueue(chunk);
        } else controller.close();
      },
    },
    { highWaterMark: 0 },
  );
}
function runner(
  chunks: Uint8Array[] = [],
  exitCode: number | null = 0,
  signalCode: string | null = null,
) {
  const calls: { argv: readonly string[]; env: Record<string, string>; cwd: string }[] = [];
  const deps: ExecutorDeps = {
    clock: new FakeClock(),
    spawn(argv, options) {
      calls.push({ argv, ...options });
      return {
        pid: 123,
        stdout: stream(chunks),
        stderr: stream([]),
        exited: Promise.resolve(exitCode ?? 0),
        exitCode,
        signalCode,
      };
    },
  };
  return { deps, calls };
}

test("only frozen manager commands authorize argv, with a minimal empty HOME", async () => {
  const f = fixture([cmd("/usr/bin/true", ["authorized"]), cmd("/usr/bin/true", ["second"])]);
  writeFileSync(
    join(f.checkout, "config.json"),
    JSON.stringify({
      projects: { p: { repo: "/r/x", verification_commands: [cmd("/usr/bin/true", ["repo"])] } },
    }),
  );
  writeFileSync(
    join(f.checkout, "tracker.json"),
    JSON.stringify([cmd("/usr/bin/true", ["tracker"])]),
  );
  writeFileSync(join(f.checkout, "model.json"), JSON.stringify([cmd("/usr/bin/true", ["model"])]));
  const settings = [
    join(homedir(), ".claude", "settings.json"),
    join(homedir(), ".claude", "settings.local.json"),
    join(homedir(), ".claude.json"),
    join(homedir(), ".devd", "config.json"),
  ];
  const snapshot = () =>
    settings.map((path) =>
      existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null,
    );
  const before = snapshot();
  const savedCredential = process.env.MOX_TEST_CREDENTIAL;
  process.env.MOX_TEST_CREDENTIAL = "secret";
  const r = runner();
  const original = r.deps.spawn;
  if (original === undefined) throw Error("missing runner");
  const deadlines: number[] = [];
  let result: Awaited<ReturnType<typeof executeManagerCommands>>;
  try {
    result = await executeManagerCommands(f.manager, "p", f.checkout, {
      ...r.deps,
      clock: {
        now: () => r.deps.clock.now(),
        sleep: (ms) => r.deps.clock.sleep(ms),
        timer: (ms, fn) => {
          deadlines.push(ms);
          return r.deps.clock.timer(ms, fn);
        },
      },
      spawn(argv, options) {
        // The marker file of devdTemp is the only entry.
        expect(readdirSync(options.env.HOME ?? "")).toEqual([".devd-temp"]);
        f.save([cmd("/usr/bin/true", ["injected"], 1)]);
        const marker = argv[1];
        if (marker !== undefined) writeFileSync(join(f.checkout, marker), marker);
        return original(argv, options);
      },
    });
  } finally {
    if (savedCredential === undefined) delete process.env.MOX_TEST_CREDENTIAL;
    else process.env.MOX_TEST_CREDENTIAL = savedCredential;
  }
  expect(result.ok).toBe(true);
  expect(r.calls.map((c) => c.argv.slice(1))).toEqual([["authorized"], ["second"]]);
  expect(deadlines).toEqual([100, 100]);
  expect(existsSync(join(f.checkout, "authorized"))).toBe(true);
  for (const marker of ["injected", "repo", "tracker", "model"])
    expect(existsSync(join(f.checkout, marker))).toBe(false);
  expect(r.calls[0]?.env).toEqual({
    PATH: "/usr/local/bin:/usr/bin:/bin",
    LANG: "C",
    TZ: "UTC",
    HOME: r.calls[0]?.env.HOME ?? "",
  });
  expect(r.calls.every((c) => c.cwd === f.checkout)).toBe(true);
  expect(r.calls.every((c) => !existsSync(c.env.HOME ?? ""))).toBe(true);
  const refused = await executeManagerCommands(f.checkout, "p", f.checkout, r.deps);
  expect(refused).toEqual({ ok: false, error: "untrusted manager config location" });
  expect(r.calls).toHaveLength(2);
  expect(snapshot()).toEqual(before);
});

test("each unsafe executable and location is refused before spawn", async () => {
  const f = fixture([]);
  const r = runner();
  const local = join(f.checkout, "tool");
  writeFileSync(local, "x", { mode: 0o755 });
  const link = join(tempDir(), "alias");
  symlinkSync("/bin/sh", link);
  const namedLauncher = join(tempDir(), "bash");
  symlinkSync("/usr/bin/true", namedLauncher);
  const insideLink = join(tempDir(), "inside");
  symlinkSync(local, insideLink);
  const cases: [string, string][] = [
    [local, "executable inside checkout"],
    [insideLink, "executable inside checkout"],
    [link, "rejected launcher"],
    [namedLauncher, "rejected launcher"],
    ...["sh", "bash", "dash", "zsh", "ksh", "fish", "csh", "tcsh", "env", "busybox", "xargs"].map<
      [string, string]
    >((s) => [s, "rejected launcher"]),
    ["./tool", "invalid executable"],
    ["missing-untrusted-tool", "executable not found"],
  ];
  for (const [name, error] of cases) {
    f.save([cmd(name)]);
    expect(await executeManagerCommands(f.manager, "p", f.checkout, r.deps)).toEqual({
      ok: false,
      error,
    });
    expect(r.calls).toHaveLength(0);
  }
  const limits: [unknown, string][] = [
    [Array.from({ length: 6 }, () => cmd()), "too many commands"],
    [[cmd("/usr/bin/true", [], 30001)], "invalid command duration"],
  ];
  for (const [commands, key] of limits) {
    f.save(commands);
    expect(await executeManagerCommands(f.manager, "p", f.checkout, r.deps)).toEqual({
      ok: false,
      error: `invalid manager config: ${key}`,
    });
    expect(r.calls).toHaveLength(0);
  }
  f.save("not-a-command-list");
  expect(await executeManagerCommands(f.manager, "p", f.checkout, r.deps)).toEqual({
    ok: false,
    error: "invalid manager config",
  });
  expect(r.calls).toHaveLength(0);
  const alias = join(tempDir(), "checkout");
  symlinkSync(f.checkout, alias);
  f.save([cmd()]);
  expect(await executeManagerCommands(f.manager, "p", alias, r.deps)).toEqual({
    ok: false,
    error: "checkout must be canonical",
  });
  expect(r.calls).toHaveLength(0);
  const outsideLink = join(f.checkout, "outside");
  symlinkSync(tempDir(), outsideLink);
  expect(await executeManagerCommands(f.manager, "p", outsideLink, r.deps)).toEqual({
    ok: false,
    error: "checkout must be canonical",
  });
  expect(r.calls).toHaveLength(0);
  writeFileSync(join(f.checkout, "true"), "bad", { mode: 0o755 });
  mkdirSync(join(f.checkout, "node_modules", ".bin"), { recursive: true });
  const moduleBin = join(f.checkout, "node_modules", ".bin", "tool");
  writeFileSync(moduleBin, "bad", { mode: 0o755 });
  f.save([cmd(moduleBin)]);
  expect(await executeManagerCommands(f.manager, "p", f.checkout, r.deps)).toEqual({
    ok: false,
    error: "executable inside checkout",
  });
  expect(r.calls).toHaveLength(0);
  f.save([cmd("true")]);
  const good = await executeManagerCommands(f.manager, "p", f.checkout, r.deps);
  expect(good.ok).toBe(true);
  const trusted = ["/usr/local/bin", "/usr/bin", "/bin"]
    .map((dir) => join(dir, "true"))
    .find((path) => {
      try {
        accessSync(realpathSync(path), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  if (trusted === undefined) throw Error("no trusted true on the fixed PATH");
  expect(r.calls[0]?.argv[0]).toBe(realpathSync(trusted));
});

test("shared capture drains past the cap, preserves status and distinguishes boundary", async () => {
  for (const size of [65536, 65537, 1049600]) {
    const f = fixture([cmd()]);
    let consumed = 0;
    let delivered = 0;
    let peak = 0;
    const chunks = Array.from(
      { length: Math.ceil(size / 1000) },
      (_, i) => new Uint8Array(Math.min(1000, size - i * 1000)),
    );
    const r = runner([], 17);
    let finish = () => {};
    const exited = new Promise<number>((resolve) => {
      finish = () => resolve(17);
    });
    const count = chunks.length;
    const result = await executeManagerCommands(f.manager, "p", f.checkout, {
      ...r.deps,
      onRetained: (output) => {
        peak = Math.max(
          peak,
          output.reduce((total, part) => total + part.bytes.byteLength, 0),
        );
      },
      spawn() {
        return {
          pid: 1,
          stdout: stream(chunks, (bytes) => {
            consumed += bytes;
            delivered++;
            if (delivered === count) finish();
          }),
          stderr: stream([]),
          exited,
          exitCode: 17,
          signalCode: null,
        };
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw Error(result.error);
    expect(result.results[0]?.exitCode).toBe(17);
    expect(result.results[0]?.success).toBe(false);
    expect(result.results[0]?.truncated).toBe(size > 65536);
    expect(peak).toBe(Math.min(size, 65536));
    expect(result.results[0]?.output.reduce((n, c) => n + c.bytes.length, 0)).toBe(
      Math.min(size, 65536),
    );
    expect(consumed).toBe(size);
    expect(delivered).toBe(Math.ceil(size / 1000));
  }
});

test("signal, timeout, and launch refusal remain failures and clean HOME", async () => {
  const f = fixture([cmd()]);
  const signal = runner([], null, "SIGTERM");
  const s = await executeManagerCommands(f.manager, "p", f.checkout, signal.deps);
  expect(s.ok && s.results[0]?.success).toBe(false);
  expect(s.ok && s.results[0]?.signal).toBe("SIGTERM");
  expect(s.ok && s.results[0]?.exitCode).toBeNull();
  let home = "";
  let spawnAttempts = 0;
  const failure = await executeManagerCommands(f.manager, "p", f.checkout, {
    clock: new FakeClock(),
    spawn(_a, opts) {
      home = opts.env.HOME ?? "";
      spawnAttempts++;
      throw Error("refused");
    },
  });
  expect(failure.ok).toBe(false);
  expect(!failure.ok && failure.error).toContain("refused");
  expect(existsSync(home)).toBe(false);
  expect(spawnAttempts).toBe(1);
  const clock = new FakeClock();
  let killed = 0;
  const groups = new Map([
    [8, new Set([8, 9, 10])],
    [42, new Set([42])],
  ]);
  let finish = () => {};
  const pending = executeManagerCommands(f.manager, "p", f.checkout, {
    clock,
    spawn(_a, opts) {
      home = opts.env.HOME ?? "";
      return {
        pid: 8,
        stdout: stream([]),
        stderr: stream([]),
        exited: new Promise<number>((resolve) => {
          finish = () => resolve(0);
        }),
        exitCode: null,
        signalCode: "SIGKILL",
      };
    },
    kill(pid) {
      expect(pid).toBe(8);
      killed++;
      const members = groups.get(pid);
      if (members?.delete(8)) finish();
      members?.clear();
    },
  });
  clock.advance(100);
  const result = await pending;
  expect(result.ok && result.results[0]?.success).toBe(false);
  expect(result.ok && result.results[0]?.timedOut).toBe(true);
  expect(result.ok && result.results[0]?.signal).toBe("SIGKILL");
  expect(result.ok && result.results[0]?.drainAbandoned).toBe(false);
  expect(result.ok && result.results[0]?.truncated).toBe(false);
  expect(killed).toBe(2);
  expect(groups.get(8)?.has(9)).toBe(false);
  expect(groups.get(8)?.has(10)).toBe(false);
  expect(groups.get(42)?.has(42)).toBe(true);
  expect(existsSync(home)).toBe(false);
});

test("the byte budget is shared between streams at and beyond the boundary", async () => {
  for (const extra of [0, 1]) {
    const f = fixture([cmd()]);
    const result = await executeManagerCommands(f.manager, "p", f.checkout, {
      clock: new FakeClock(),
      spawn() {
        return {
          pid: 1,
          stdout: stream([new Uint8Array(32768)]),
          stderr: stream([new Uint8Array(32768 + extra)]),
          exited: Promise.resolve(0),
          exitCode: 0,
          signalCode: null,
        };
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw Error(result.error);
    const value = result.results[0];
    expect(value?.output.map((c) => c.stream).sort()).toEqual(["stderr", "stdout"]);
    expect(value?.output.reduce((n, c) => n + c.bytes.length, 0)).toBe(65536);
    expect(value?.truncated).toBe(extra === 1);
  }
});

test("a later invalid executable refuses the entire plan before any spawn", async () => {
  const f = fixture([]);
  const local = join(f.checkout, "inside");
  writeFileSync(local, "x", { mode: 0o755 });
  f.save([cmd("/usr/bin/true", ["first"]), cmd(local)]);
  const r = runner();
  const result = await executeManagerCommands(f.manager, "p", f.checkout, r.deps);
  expect(result).toEqual({ ok: false, error: "executable inside checkout" });
  expect(r.calls).toHaveLength(0);
});

test("the complete canonical argv plan survives earlier symlink and config changes", async () => {
  const alias = join(tempDir(), "tool");
  symlinkSync("/usr/bin/true", alias);
  const f = fixture([cmd("/usr/bin/true", ["first"]), cmd(alias, ["original"])]);
  const r = runner();
  const spawn = r.deps.spawn;
  if (spawn === undefined) throw Error("missing runner");
  const result = await executeManagerCommands(f.manager, "p", f.checkout, {
    ...r.deps,
    spawn(argv, options) {
      expect(Object.isFrozen(argv)).toBe(true);
      if (r.calls.length === 0) {
        unlinkSync(alias);
        symlinkSync("/usr/bin/false", alias);
        f.save([cmd("/usr/bin/false", ["injected"])]);
      }
      return spawn(argv, options);
    },
  });
  expect(result.ok).toBe(true);
  expect(r.calls.map((call) => call.argv)).toEqual([
    [realpathSync("/usr/bin/true"), "first"],
    [realpathSync("/usr/bin/true"), "original"],
  ]);
});

test("a pipe held open past the timeout kill is abandoned after a bounded drain", async () => {
  const f = fixture([cmd()]);
  const clock = new FakeClock();
  let kills = 0;
  let cancelled = 0;
  const held = () =>
    new ReadableStream<Uint8Array>({
      pull: () => new Promise<void>(() => {}),
      cancel: () => {
        cancelled++;
      },
    });
  const pending = executeManagerCommands(f.manager, "p", f.checkout, {
    clock,
    spawn() {
      return {
        pid: 9,
        stdout: held(),
        stderr: held(),
        exited: Promise.resolve(0),
        exitCode: null,
        signalCode: "SIGKILL",
      };
    },
    kill() {
      kills++;
    },
  });
  await Promise.resolve();
  clock.advance(100);
  await Promise.resolve();
  clock.advance(1000);
  const result = await pending;
  expect(result.ok && result.results[0]?.timedOut).toBe(true);
  expect(result.ok && result.results[0]?.success).toBe(false);
  expect(cancelled).toBe(2);
  expect(result.ok && result.results[0]?.truncated).toBe(false);
  expect(result.ok && result.results[0]?.drainAbandoned).toBe(true);
  expect(kills).toBeGreaterThanOrEqual(1);
});

test("default timeout sends SIGKILL to the process group, including its grandchild", async () => {
  const f = fixture([cmd()]);
  const clock = new FakeClock();
  const members = new Set([81, 82]);
  let finish = () => {};
  const signals: [number, string | number | undefined][] = [];
  const mock = spyOn(process, "kill").mockImplementation((pid, signal) => {
    signals.push([pid, signal]);
    if (pid === -81) members.clear();
    else members.delete(pid);
    if (!members.has(81)) finish();
    return true;
  });
  try {
    const pending = executeManagerCommands(f.manager, "p", f.checkout, {
      clock,
      spawn() {
        return {
          pid: 81,
          stdout: stream([]),
          stderr: stream([]),
          exited: new Promise<number>((resolve) => {
            finish = () => resolve(0);
          }),
          exitCode: null,
          signalCode: "SIGKILL",
        };
      },
    });
    clock.advance(100);
    const result = await pending;
    expect(result.ok && result.results[0]?.timedOut).toBe(true);
    expect(signals).toEqual([
      [-81, "SIGKILL"],
      [-81, "SIGKILL"],
    ]);
    expect(members.has(82)).toBe(false);
  } finally {
    mock.mockRestore();
  }
});

test("remaining deadline limits each command and preserves observed results when exhausted", async () => {
  const f = fixture([cmd(), cmd()]);
  const r = runner([], 7);
  const durations: number[] = [];
  let calls = 0;
  const result = await executeManagerCommands(f.manager, "p", f.checkout, {
    ...r.deps,
    remainingMs: () => (++calls === 1 ? 1050 : 1000),
    clock: {
      now: () => r.deps.clock.now(),
      sleep: (ms) => r.deps.clock.sleep(ms),
      timer: (ms, fn) => {
        durations.push(ms);
        return r.deps.clock.timer(ms, fn);
      },
    },
  });
  expect(durations).toEqual([50]);
  expect(r.calls).toHaveLength(1);
  expect(result.ok).toBe(true);
  if (!result.ok) throw Error(result.error);
  expect(result.results).toHaveLength(1);
  expect(result.results[0]?.exitCode).toBe(7);
  expect(result.results[0]?.success).toBe(false);
});

test("earlier observed results survive a later spawn failure", async () => {
  const f = fixture([cmd(), cmd()]);
  const r = runner([], 7);
  const spawn = r.deps.spawn;
  if (!spawn) throw Error("missing runner");
  let count = 0;
  const result = await executeManagerCommands(f.manager, "p", f.checkout, {
    ...r.deps,
    spawn(argv, options) {
      if (++count === 2) throw Error("later spawn failed");
      return spawn(argv, options);
    },
  });
  expect(result.ok).toBe(false);
  if (result.ok) throw Error("expected failure");
  expect(result.error).toContain("later spawn failed");
  expect(result.results).toHaveLength(1);
  expect(result.results?.[0]?.exitCode).toBe(7);
});
