import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const STALE = 15 * 60_000;
const MIN = 60_000;
const A = CardId.parse("A-1");
const GONE = 2 ** 22 + 12345;

describe("devd verify refuses a second run of one card", () => {
  function run(seed: (s: Store, clock: FakeClock) => void) {
    const home = tempDir("verify-one-cli-");
    mkdirSync(join(home, ".devd"));
    const check = join(home, "check.json");
    writeFileSync(check, JSON.stringify({ no_behaviour: "docs" }));
    const clock = new FakeClock(100 * MIN);
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    seed(s.value, clock);
    let err = "";
    let called = 0;
    const never = (w: string) => () => {
      throw new Error(`never ${w}`);
    };
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: markCheckout(home),
      out: () => {},
      err: (t) => (err += t),
      which: () => null,
      tracker: never("a tracker"),
      reviewer: never("a reviewer"),
      verifyResults: storedVerifyResults,
      runner: never("a session"),
      git: gitRunner,
      codeHost: never("a code host"),
      readStdin: async () => "",
      verifyCard: async () => {
        called++;
        return { result: null, error: null };
      },
    };
    return main(["verify", "--card", "A-1", "--check", check], deps).then((code) => ({
      code,
      err,
      called,
      store: s.value,
    }));
  }

  test("a live admitted row refuses the card", async () => {
    const r = await run((s) => s.appendEvent("verify.admitted", { card: A, pid: process.pid }));
    expect(r.code).toBe(1);
    expect(r.err).toContain(`already-running (pid ${process.pid})`);
    expect(r.called).toBe(0);
    expect(r.store.eventsOfKind("verify.admitted").length).toBe(1);
  });

  test("a dead row does not block", async () => {
    const r = await run((s) => s.appendEvent("verify.admitted", { card: A, pid: GONE }));
    expect(r.called).toBe(1);
    expect(r.err).not.toContain("already-running");
  });

  test("a young null-pid row blocks and an old one does not", async () => {
    const young = await run((s, c) => {
      c.advance(-MIN);
      s.appendEvent("verify.admitted", { card: A, pid: null });
      c.advance(MIN);
    });
    expect(young.err).toContain("already-running");
    expect(young.called).toBe(0);
    const old = await run((s, c) => {
      c.advance(-(STALE + MIN));
      s.appendEvent("verify.admitted", { card: A, pid: null });
      c.advance(STALE + MIN);
    });
    expect(old.called).toBe(1);
  });
});

describe("a full verify inside a Linux session", () => {
  function setup(env: Record<string, string>, platform: string) {
    const home = tempDir("verify-detach-");
    mkdirSync(join(home, ".devd"), { recursive: true });
    // The macOS path runs repo commands in the sandbox runtime, so `srt` must be on PATH.
    mkdirSync(join(home, "bin"), { recursive: true });
    writeFileSync(join(home, "bin", "srt"), "#!/bin/sh\n", { mode: 0o755 });
    const calls: { cmd: string; args: string[] }[] = [];
    let verified = 0;
    let out = "";
    let err = "";
    const never = (w: string) => () => {
      throw new Error(`never ${w}`);
    };
    const result = (exitCode: number, stdout = ""): RunOutput => ({
      pid: 1,
      exitCode,
      signal: null,
      timedOut: false,
      stdout,
      stderr: "",
      truncated: false,
      durationMs: 0,
    });
    const fakes: Record<string, (a: string[]) => RunOutput> = {};
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home, PATH: join(home, "bin"), ...env },
      cwd: markCheckout(home),
      out: (t) => (out += t),
      err: (t) => (err += t),
      which: () => null,
      tracker: never("a tracker"),
      reviewer: never("a reviewer"),
      verifyResults: storedVerifyResults,
      runner: never("a session"),
      git: gitRunner,
      codeHost: never("a code host"),
      readStdin: async () => "",
      platform,
      verifyCard: async () => {
        verified++;
        return { result: null, error: null };
      },
      exec: async (req) => {
        const args = req.args ?? [];
        calls.push({ cmd: req.cmd, args });
        return ok(fakes[req.cmd]?.(args) ?? result(0));
      },
    };
    return {
      home,
      deps,
      calls,
      fakes,
      result,
      verified: () => verified,
      out: () => out,
      err: () => err,
    };
  }
  const args = ["verify", "--full", "--card", "FRX-1"];

  test("runs again in its own unit", async () => {
    const s = setup({ DEVD_SESSION_ID: "s1", SAMPLE_VAR: "1" }, "linux");
    s.fakes["systemd-run"] = (a) => {
      const log =
        a.find((x) => x.startsWith("DEVD_VERIFY_LOG="))?.slice("DEVD_VERIFY_LOG=".length) ?? "";
      writeFileSync(log, "line one\n");
      writeFileSync(`${log}.status`, "0\n");
      return s.result(0);
    };
    const code = await main(args, s.deps);
    expect(code).toBe(0);
    expect(s.out()).toContain("line one");
    const call = s.calls.find((c) => c.cmd === "systemd-run");
    const a = call?.args.join(" ") ?? "";
    expect(a).toContain("--user");
    expect(a).toContain("--collect");
    expect(a).toContain("--same-dir");
    expect(a).toMatch(/--unit devd-verify-FRX-1-/);
    expect(a).toContain("--setenv SAMPLE_VAR");
    expect(a).toContain("--setenv DEVD_VERIFY_DETACHED=1");
    expect(a).toMatch(/--setenv DEVD_VERIFY_LOG=/);
    expect(a).toEndWith("verify --full --card FRX-1");
    expect(s.verified()).toBe(0);
  });

  test("shows a log larger than one read, whole", async () => {
    const s = setup({ DEVD_SESSION_ID: "s1" }, "linux");
    const big = `${"é".repeat(100_000)}\nend\n`;
    s.fakes["systemd-run"] = (a) => {
      const log =
        a.find((x) => x.startsWith("DEVD_VERIFY_LOG="))?.slice("DEVD_VERIFY_LOG=".length) ?? "";
      writeFileSync(log, big);
      writeFileSync(`${log}.status`, "0\n");
      return s.result(0);
    };
    expect(await main(args, s.deps)).toBe(0);
    expect(s.out()).toBe(big);
  });

  test("returns the inner status", async () => {
    const s = setup({ DEVD_SESSION_ID: "s1" }, "linux");
    s.fakes["systemd-run"] = (a) => {
      const log =
        a.find((x) => x.startsWith("DEVD_VERIFY_LOG="))?.slice("DEVD_VERIFY_LOG=".length) ?? "";
      writeFileSync(`${log}.status`, "1\n");
      return s.result(0);
    };
    expect(await main(args, s.deps)).toBe(1);
  });

  test("a failed systemd-run is detach-failed", async () => {
    const s = setup({ DEVD_SESSION_ID: "s1" }, "linux");
    s.fakes["systemd-run"] = () => s.result(1);
    expect(await main(args, s.deps)).not.toBe(0);
    expect(s.err()).toContain("detach-failed");
  });

  test("an inactive unit with no status is detach-failed", async () => {
    const s = setup({ DEVD_SESSION_ID: "s1" }, "linux");
    s.fakes.systemctl = () => s.result(3, "inactive\n");
    expect(await main(args, s.deps)).not.toBe(0);
    expect(s.err()).toContain("detach-failed");
  });

  test.each([
    ["already detached", { DEVD_SESSION_ID: "s1", DEVD_VERIFY_DETACHED: "1" }, "linux"],
    ["macOS", { DEVD_SESSION_ID: "s1" }, "darwin"],
    ["no session", {}, "linux"],
  ])("%s runs in-process", async (_n, env, platform) => {
    const s = setup(env, platform);
    await main(args, s.deps);
    expect(s.calls.some((c) => c.cmd === "systemd-run")).toBe(false);
    expect(s.verified()).toBe(1);
  });
});
