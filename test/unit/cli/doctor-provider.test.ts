import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import type { ObservedState, ProviderError } from "../../../src/machines/provider.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { claudeRuns, fakeTransport, ran, workerReady } from "../../helpers/fake-transport.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };
const provider = (instance: string): ProviderConfig => ({
  kind: "gce",
  project: "p",
  zone: "z",
  instance,
  account: "a@b.c",
  tailscale: true,
});
const CONFIG = {
  machines: {
    hq: { slots: 4, provider: provider("hqvm") },
    vm: { slots: 1, ssh: SSH, provider: provider("vm1") },
  },
};

type Exec = (req: RunRequest) => Promise<Result<RunOutput, RunError>>;
const TAILSCALE: Exec = async (req) => {
  if (req.cmd === "tailscale" && req.args?.join(" ") === "status --json")
    return ran(0, JSON.stringify({ Peer: {} }));
  throw new Error(`a stray process: ${req.cmd}`);
};

async function doctor(opts: {
  config?: { machines: Record<string, unknown>; db_path?: string };
  providers?: CliDeps["providers"];
  transport?: CliDeps["transport"];
  exec?: Exec;
  record?: { machine: string; state: "running" | "stopping" | "stopped" };
  dbPath?: string;
  args?: string[];
}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeClaudePlugins(home);
  const config = opts.config;
  const withDb =
    config === undefined || opts.dbPath === undefined
      ? config
      : { ...config, db_path: opts.dbPath };
  if (withDb !== undefined)
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(withDb));
  if (opts.record !== undefined) {
    const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
    if (!s.ok) throw new Error("store");
    s.value.setMachinePower({ ...opts.record, changed_at: 1, idle_polls: 0 });
    s.value.close();
  }
  let out = "";
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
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
    transport: opts.transport,
    providers: opts.providers,
    exec: opts.exec ?? TAILSCALE,
  };
  const code = await doctorCommand(opts.args ?? [], deps);
  return { code, out, home };
}

const DEVD_PROBE = ["command", "-v", "devd"];
const vmProbe = () =>
  fakeTransport([
    { machine: "vm", argv: ["true"], result: ran(0) },
    { machine: "vm", argv: DEVD_PROBE, result: ran(0, "/usr/local/bin/devd\n") },
    { machine: "vm", argv: ["devd", "--version"], result: ran(0, `${TEST_VERSION}\n`) },
    claudeRuns("vm"),
    workerReady("vm", TEST_VERSION),
  ]);

describe("devd doctor: provider status", () => {
  test("running with no record is probed once", async () => {
    const p = fakeProviders({ vm1: "running" });
    const transport = vmProbe();
    const res = await doctor({ config: CONFIG, providers: p.factory, transport });
    expect(res.out).toContain("ok   machine vm provider: running (recorded: none)\n");
    expect(transport.calls.map((c) => c.machine)).toEqual(["vm", "vm", "vm", "vm", "vm"]);
    expect(res.code).toBe(0);
    expect(p.calls.map((c) => c.instance)).toEqual(["vm1"]);
  });

  test("changing with a stopping record", async () => {
    const res = await doctor({
      config: CONFIG,
      providers: fakeProviders({ vm1: "changing" }).factory,
      transport: vmProbe(),
      record: { machine: "vm", state: "stopping" },
    });
    expect(res.out).toContain("ok   machine vm provider: changing (recorded: stopping)\n");
  });

  test("a recorded stopped machine is not probed", async () => {
    const transport = vmProbe();
    const res = await doctor({
      config: CONFIG,
      providers: fakeProviders({ vm1: "stopped" }).factory,
      transport,
      record: { machine: "vm", state: "stopped" },
    });
    expect(res.out).toContain("ok   machine vm provider: stopped (recorded: stopped)\n");
    expect(res.out).toContain("ok   machine vm: skipped: recorded stopped\n");
    expect(transport.calls).toEqual([]);
  });

  test("a stopped cloud state with no record is probed", async () => {
    const transport = vmProbe();
    await doctor({
      config: CONFIG,
      providers: fakeProviders({ vm1: "stopped" }).factory,
      transport,
    });
    expect(transport.calls).toHaveLength(5);
  });

  test("running in the cloud with a stopped record is skipped and shows the disagreement", async () => {
    const transport = vmProbe();
    const res = await doctor({
      config: CONFIG,
      providers: fakeProviders({ vm1: "running" }).factory,
      transport,
      record: { machine: "vm", state: "stopped" },
    });
    expect(res.out).toContain("provider: running (recorded: stopped)");
    expect(transport.calls).toEqual([]);
  });

  test("a provider error fails the run with the fix", async () => {
    const failed: ProviderError = { kind: "failed", exitCode: 1, detail: "denied" };
    const a = await doctor({
      config: CONFIG,
      providers: fakeProviders({ vm1: failed }).factory,
      transport: vmProbe(),
    });
    expect(a.out).toContain(
      "FAIL machine vm provider: the cloud command failed (exit 1): denied (fix: check that gcloud works for this account, project and zone)\n",
    );
    expect(a.code).toBe(1);
    const b = await doctor({
      config: CONFIG,
      providers: fakeProviders({ vm1: { kind: "spawn-failed", detail: "ENOENT" } }).factory,
      transport: vmProbe(),
    });
    expect(b.out).toContain("(fix: install gcloud)");
  });

  test("hq is never asked", async () => {
    const p = fakeProviders({ vm1: "running" });
    await doctor({ config: CONFIG, providers: p.factory, transport: vmProbe() });
    expect(p.built.map((c) => c.instance)).toEqual(["vm1"]);
  });
});

describe("devd doctor: shape", () => {
  test("no provider block: no factory, no store, no process, no new JSON keys", async () => {
    const p = fakeProviders({});
    const config = { machines: { vm: { slots: 1, ssh: SSH } } };
    const res = await doctor({
      config,
      providers: p.factory,
      transport: vmProbe(),
      exec: async () => {
        throw new Error("doctor started a process");
      },
      args: ["--json"],
    });
    const json = JSON.parse(res.out);
    expect("providers" in json).toBe(false);
    expect("key_expiry" in json).toBe(false);
    expect(p.built).toEqual([]);
    expect(existsSync(join(res.home, ".devd", "devd.db"))).toBe(false);
  });

  test("--json has the provider fields", async () => {
    const res = await doctor({
      config: CONFIG,
      providers: fakeProviders({ vm1: "running" }).factory,
      transport: vmProbe(),
      args: ["--json"],
    });
    expect(JSON.parse(res.out).providers.vm).toEqual({
      ok: true,
      state: "running",
      recorded: null,
      result: "running (recorded: none)",
      fix: null,
    });
    expect(JSON.parse(res.out).key_expiry).toEqual([
      { kind: "no-peer", machine: "vm", host: "vm.tail.net" },
    ]);
  });

  test("a store that will not open prints a note and probes the machine", async () => {
    const home = tempDir();
    const transport = vmProbe();
    const res = await doctor({
      config: CONFIG,
      providers: fakeProviders({ vm1: "stopped" }).factory,
      transport,
      dbPath: home,
    });
    expect(res.out).toContain("note power records unreadable:");
    expect(res.out).toContain("provider: stopped (recorded: none)");
    expect(transport.calls).toHaveLength(5);
  });

  test("the default factory is the GCE one", async () => {
    const exec: Exec = async (req) => {
      if (req.cmd === "gcloud") {
        expect(req.args?.join(" ")).toBe(
          "compute instances describe vm1 --project p --zone z --account a@b.c --format json",
        );
        return ran(0, '{"status":"RUNNING"}');
      }
      return TAILSCALE(req);
    };
    const res = await doctor({ config: CONFIG, transport: vmProbe(), exec });
    expect(res.out).toContain("provider: running");
  });
});

describe("devd doctor: tailscale key expiry", () => {
  const peers = {
    a: { HostName: "vm1", KeyExpiry: "2026-12-01T00:00:00Z" },
    b: { DNSName: "vm2.tail.net.", KeyExpiry: "0001-01-01T00:00:00Z" },
    c: { HostName: "x3", TailscaleIPs: ["100.1.1.3"] },
    d: { HostName: "VM4", KeyExpiry: null },
    e: { HostName: "vm5", KeyExpiry: "" },
  };
  const host = ["vm1", "vm2.tail.net", "100.1.1.3", "vm4", "VM5", "nobody"];
  const machines = Object.fromEntries(
    host.map((h, i) => [
      `m${i + 1}`,
      { slots: 1, ssh: { ...SSH, host: h }, provider: provider(`i${i + 1}`) },
    ]),
  );
  const states: Record<string, ObservedState> = Object.fromEntries(
    host.map((_, i) => [`i${i + 1}`, "running"]),
  );
  const transport = () =>
    fakeTransport(
      host.flatMap((_, i) => [
        { machine: `m${i + 1}`, argv: ["true"], result: ran(0) },
        { machine: `m${i + 1}`, argv: DEVD_PROBE, result: ran(0, "/usr/local/bin/devd\n") },
        {
          machine: `m${i + 1}`,
          argv: ["devd", "--version"],
          result: ran(0, `${TEST_VERSION}\n`),
        },
        claudeRuns(`m${i + 1}`),
        workerReady(`m${i + 1}`, TEST_VERSION),
      ]),
    );

  test("warns only for a real expiry and notes the unmatched host", async () => {
    const calls: RunRequest[] = [];
    const res = await doctor({
      config: { machines },
      providers: fakeProviders(states).factory,
      transport: transport(),
      exec: async (req) => {
        calls.push(req);
        return ran(0, JSON.stringify({ Peer: peers }));
      },
    });
    expect(res.out).toContain(
      "warn machine m1: tailscale node key expires 2026-12-01T00:00:00Z (fix: disable node key expiry for m1 in the tailscale admin page)\n",
    );
    expect(res.out.match(/^warn (?!owner push)/gm)).toHaveLength(1);
    expect(res.out.match(/^note machine \w+: no tailscale peer.*$/gm)).toEqual([
      "note machine m6: no tailscale peer matches host nobody",
    ]);
    expect(res.out).toContain("note machine m6: no tailscale peer matches host nobody\n");
    expect(res.code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe("tailscale");
    expect(calls[0]?.args).toEqual(["status", "--json"]);
  });

  const bad: [string, Result<RunOutput, RunError>][] = [
    ["exit 1", ok({ ...ran(1).value })],
    ["timeout", ok({ ...ran(0).value, timedOut: true })],
    ["spawn", err({ kind: "spawn-failed", executable: "tailscale", detail: "ENOENT" })],
    ["no Peer", ran(0, "{}")],
  ];
  for (const [name, answer] of bad) {
    test(`tailscale unavailable (${name}) is one FAIL line and exit 1`, async () => {
      const res = await doctor({
        config: { machines },
        providers: fakeProviders(states).factory,
        transport: transport(),
        exec: async () => answer,
      });
      expect(res.out.match(/^FAIL tailscale status unavailable:/gm)).toHaveLength(1);
      expect(res.out).not.toContain("no tailscale peer");
      expect(res.code).toBe(1);
    });
  }
});
