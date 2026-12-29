import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { claudeRuns, fakeTransport, ran, workerReady } from "../../helpers/fake-transport.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

afterEach(() => {
  spyOn(globalThis, "fetch").mockRestore();
});

const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };
const provider = (over: Partial<ProviderConfig> = {}): ProviderConfig => ({
  kind: "gce",
  project: "p",
  zone: "z",
  instance: "vm1",
  account: "a@b.c",
  ...over,
});

type Exec = (req: RunRequest) => Promise<Result<RunOutput, RunError>>;
type Config = Record<string, unknown>;

/** A fresh HOME holding `config`; the doctor and the tick both read it. */
function freshHome(config: Config): string {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeClaudePlugins(home);
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  return home;
}

async function doctor(config: Config, opts: { exec?: Exec; status?: "running" | "bad" } = {}) {
  const home = freshHome(config);
  const execCalls: string[] = [];
  let out = "";
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
  const providers = fakeProviders({
    vm1: opts.status === "bad" ? { kind: "spawn-failed", detail: "x" } : "running",
  });
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c)),
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: never("verify results"),
    runner: never("runner"),
    codeHost: never("code host"),
    git: never("git"),
    readStdin: async () => "",
    probe: fakeProbe(),
    version: TEST_VERSION,
    providers: providers.factory,
    transport: fakeTransport([
      { machine: "vm", argv: ["true"], result: ran(0) },
      { machine: "vm", argv: ["command", "-v", "devd"], result: ran(0, "/usr/local/bin/devd\n") },
      { machine: "vm", argv: ["devd", "--version"], result: ran(0, `${TEST_VERSION}\n`) },
      claudeRuns("vm"),
      workerReady("vm", TEST_VERSION),
    ]),
    exec: async (req) => {
      execCalls.push(req.cmd);
      if (opts.exec !== undefined) return opts.exec(req);
      return ran(1);
    },
  };
  const code = await doctorCommand([], deps);
  return { code, out, execCalls };
}

const NOT_SET_UP = {
  GCE: "ok   GCE: not set up\n",
  Tailscale: "ok   Tailscale: not set up\n",
};

describe("devd doctor: optional integrations", () => {
  test("a config with none of the three signals reports each as not set up and exits 0", async () => {
    const res = await doctor({});
    expect(res.out).toContain(NOT_SET_UP.GCE);
    expect(res.out).toContain(NOT_SET_UP.Tailscale);
    expect(res.execCalls).toEqual([]);
    expect(res.code).toBe(0);
  });

  test("a GCE provider that fails fails doctor; the other two stay not set up", async () => {
    const res = await doctor(
      { machines: { vm: { slots: 1, ssh: SSH, provider: provider() } } },
      { status: "bad" },
    );
    expect(res.out).toContain("FAIL machine vm provider:");
    expect(res.out).not.toContain("GCE: not set up");
    expect(res.out).toContain(NOT_SET_UP.Tailscale);
    expect(res.execCalls).toEqual([]);
    expect(res.code).toBe(1);
  });

  test("a tailscale setting whose check fails fails doctor; Telegram stays not set up", async () => {
    const res = await doctor(
      { machines: { vm: { slots: 1, ssh: SSH, provider: provider({ tailscale: true }) } } },
      { exec: async () => ran(1) },
    );
    expect(res.out).toContain("FAIL tailscale status unavailable:");
    expect(res.out).not.toContain("Tailscale: not set up");
    // The signal sits in the provider block, so the GCE check runs too and passes.
    expect(res.out).toContain("ok   machine vm provider: running");
    expect(res.execCalls).toEqual(["tailscale"]);
    expect(res.code).toBe(1);
  });
});

describe("devd tick: optional integrations", () => {
  test("one tick on a fresh HOME calls no gcloud, tailscale or Telegram", async () => {
    const home = freshHome({
      claude_model: "m",
      projects: { p1: { repo: "/r/o/one" } },
    });
    const clock = new FakeClock(1_800_000_000_000);
    const seed = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!seed.ok) throw new Error("store");
    seed.value.insertSession({
      session_id: "s1",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "hq",
      runtime: "claude",
      handle: "s1",
      cwd: "/nonexistent",
      status: "running",
      started_at: 1,
    });
    seed.value.close();

    const calls: Record<string, number> = { git: 0, gh: 0, tmux: 0, gcloud: 0, tailscale: 0 };
    const http = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(async () => new Response("{}"), { preconnect: () => {} }),
    );
    const runner = new StubRunner();
    // Every runner call stands for a tmux call.
    const counted = new Proxy(runner, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          calls.tmux = (calls.tmux ?? 0) + 1;
          return value.apply(target, args);
        };
      },
    });
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: (t) => {
        errText += t;
      },
      which: (c) => (c === "claude" ? "/bin/claude" : null),
      probe: fakeProbe(),
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => counted,
      git: () => async () => {
        calls.git = (calls.git ?? 0) + 1;
        return ok({ exitCode: 0, stdout: "", stderr: "" });
      },
      codeHost: () => {
        calls.gh = (calls.gh ?? 0) + 1;
        throw new Error("no code host");
      },
      readStdin: async () => "",
      exec: async (req) => {
        calls[req.cmd] = (calls[req.cmd] ?? 0) + 1;
        return err({ kind: "spawn-failed", executable: req.cmd, detail: "stub" });
      },
    };
    const code = await main(["tick"], deps);
    expect(errText).toBe("");
    expect(code).toBe(0);
    expect(calls.tmux ?? 0).toBeGreaterThan(0);
    expect(calls.gcloud).toBe(0);
    expect(calls.tailscale).toBe(0);
    expect(http).toHaveBeenCalledTimes(0);
  });
});
