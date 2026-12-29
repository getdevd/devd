import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { LATEST_SCHEMA_VERSION } from "../../../src/core/store.ts";
import { HQ_PROTOCOL } from "../../../src/core/version.ts";
import type { TransportError } from "../../../src/remote/transport.ts";
import type { MachineProbe } from "../../../src/sessions/machine.ts";
import {
  type Canned,
  claudeRuns,
  fakeTransport,
  ran,
  workerReady,
} from "../../helpers/fake-transport.ts";
import { HqWorld } from "../../helpers/hq-world.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const KEY = "/keys/id";
const SSH = { host: "vm.tail.net", user: "dev", key: KEY };

type Exec = (req: RunRequest) => Promise<Result<RunOutput, RunError>>;

/** Runs `devd doctor` on fakes. `exec` answers every process doctor starts itself. */
async function doctor(opts: {
  config?: unknown;
  transport?: CliDeps["transport"];
  exec?: Exec;
  probe?: Partial<MachineProbe>;
  args?: string[];
  env?: Record<string, string>;
}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeClaudePlugins(home);
  if (opts.config !== undefined)
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(opts.config));
  let out = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, PATH: "/usr/bin", ...opts.env },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c)),
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: () => {
      throw new Error("no verify results");
    },
    runner: () => {
      throw new Error("no runner");
    },
    codeHost: () => {
      throw new Error("no code host");
    },
    git: () => {
      throw new Error("no git");
    },
    readStdin: async () => "",
    probe: fakeProbe(opts.probe),
    version: TEST_VERSION,
    transport: opts.transport,
    exec:
      opts.exec ??
      (async () => {
        throw new Error("doctor started a process");
      }),
  };
  const code = await doctorCommand(opts.args ?? [], deps);
  return { code, out };
}

describe("devd doctor: machines", () => {
  const config = {
    machines: {
      hq: { slots: 4 },
      good: { slots: 1, ssh: SSH },
      locked: { slots: 1, ssh: { ...SSH, key: "/keys/wrong" } },
      odd: { slots: 1, ssh: SSH },
    },
  };
  const probe = (machine: string, result: Canned["result"]): Canned => ({
    machine,
    argv: ["true"],
    result,
  });

  const devdProbe = (machine: string, result: Canned["result"]): Canned => ({
    machine,
    argv: ["command", "-v", "devd"],
    result,
  });

  const versionProbe = (machine: string, result: Canned["result"]): Canned => ({
    machine,
    argv: ["devd", "--version"],
    result,
  });

  test("one reachable, one key-rejected and one failing probe print ok, the fix and probe-failed exit 7", async () => {
    const transport = fakeTransport([
      probe("good", ran(0)),
      devdProbe("good", ran(0, "/usr/local/bin/devd\n")),
      versionProbe("good", ran(0, "9.9.9\n")),
      claudeRuns("good"),
      workerReady("good", TEST_VERSION),
      probe("locked", err({ kind: "key-rejected", detail: "Permission denied (publickey)." })),
      probe("odd", ran(7)),
    ]);
    const res = await doctor({ config, transport });
    expect(res.out).toContain("ok   machine good: ok\n");
    expect(res.out).toContain(
      "FAIL machine locked: key-rejected (fix: install the public half of /keys/wrong in locked's authorized_keys)\n",
    );
    expect(res.out).toContain("FAIL machine odd: probe-failed exit 7\n");
    expect(res.code).toBe(1);
    // hq is this machine: it is never probed over the transport.
    expect(transport.calls.map((c) => c.machine).sort()).toEqual([
      "good",
      "good",
      "good",
      "good",
      "good",
      "locked",
      "odd",
    ]);
  });

  test("each error kind prints its fix", async () => {
    const kinds: [TransportError, string][] = [
      [{ kind: "unreachable", detail: "x" }, "check good in tailscale status"],
      [
        { kind: "host-key-changed", detail: "x" },
        "check good was not replaced, then remove its line from known_hosts",
      ],
    ];
    for (const [error, fix] of kinds) {
      const res = await doctor({
        config: { machines: { good: { slots: 1, ssh: SSH } } },
        transport: fakeTransport([probe("good", err(error))]),
      });
      expect(res.out).toContain(`FAIL machine good: ${error.kind} (fix: ${fix})\n`);
      expect(res.code).toBe(1);
    }
  });

  test("all machines ok keeps doctor's exit code at 0", async () => {
    const res = await doctor({
      config: { machines: { good: { slots: 1, ssh: SSH } } },
      transport: fakeTransport([
        probe("good", ran(0)),
        devdProbe("good", ran(0, "/usr/local/bin/devd\n")),
        versionProbe("good", ran(0, "9.9.9\n")),
        claudeRuns("good"),
        workerReady("good", TEST_VERSION),
      ]),
    });
    expect(res.out).toContain("ok   machine good devd on ssh PATH: ok\n");
    expect(res.code).toBe(0);
  });

  test("devd missing from the ssh PATH prints devd-not-on-path with the fix and fails", async () => {
    const res = await doctor({
      config: { machines: { good: { slots: 1, ssh: SSH } } },
      transport: fakeTransport([
        probe("good", ran(0)),
        devdProbe("good", ran(1)),
        workerReady("good", TEST_VERSION),
      ]),
    });
    expect(res.out).toContain("ok   machine good: ok\n");
    expect(res.out).toContain(
      "FAIL machine good devd on ssh PATH: devd-not-on-path (fix: put devd on the non-interactive ssh PATH (for example a symlink in /usr/local/bin))\n",
    );
    expect(res.code).toBe(1);
  });

  test("a devd of another version on the ssh PATH prints devd-version-mismatch, the path and the fix, and fails", async () => {
    const config = { machines: { good: { slots: 1, ssh: SSH } } };
    const transport = () =>
      fakeTransport([
        probe("good", ran(0)),
        devdProbe("good", ran(0, "/usr/local/bin/devd\n")),
        versionProbe("good", ran(0, "0.8.13\n")),
        claudeRuns("good"),
        workerReady("good", TEST_VERSION),
      ]);
    const fix =
      'on good run scripts/install.sh 9.9.9, or: sudo -n ln -sfn "$HOME/.devd/bin/9.9.9/devd" /usr/local/bin/devd';
    const res = await doctor({ config, transport: transport() });
    expect(res.out).toContain(
      `FAIL machine good devd on ssh PATH: devd-version-mismatch: /usr/local/bin/devd runs 0.8.13, this devd is 9.9.9 (fix: ${fix})\n`,
    );
    expect(res.code).toBe(1);
    const json = await doctor({ config, transport: transport(), args: ["--json"] });
    const found = JSON.parse(json.out).devd_on_ssh_path.good;
    expect(found.result).toBe("devd-version-mismatch");
    expect(found.fix).toBe(fix);
  });

  test("--json carries the devd check of each probed machine", async () => {
    const res = await doctor({
      config: { machines: { good: { slots: 1, ssh: SSH }, odd: { slots: 1, ssh: SSH } } },
      transport: fakeTransport([
        probe("good", ran(0)),
        devdProbe("good", ran(127)),
        probe("odd", ran(7)),
      ]),
      args: ["--json"],
    });
    expect(JSON.parse(res.out).devd_on_ssh_path).toEqual({
      good: {
        ok: false,
        result: "devd-not-on-path",
        fix: "put devd on the non-interactive ssh PATH (for example a symlink in /usr/local/bin)",
      },
    });
  });

  test("--json carries a machines part", async () => {
    const res = await doctor({
      config: { machines: { good: { slots: 1, ssh: SSH } } },
      transport: fakeTransport([
        probe("good", ran(0)),
        devdProbe("good", ran(0, "/usr/local/bin/devd\n")),
        versionProbe("good", ran(0, "9.9.9\n")),
        claudeRuns("good"),
        workerReady("good", TEST_VERSION),
      ]),
      args: ["--json"],
    });
    expect(JSON.parse(res.out).machines).toEqual({
      good: { ok: true, result: "ok", fix: null },
    });
  });
});

/** Written out from the output of the commit before machines existed, with the same fakes, plus the owner push line. */
const BEFORE_TEXT = [
  "devd 9.9.9",
  "ok   devd on PATH",
  "ok   git found",
  "ok   gh found",
  "ok   claude found",
  "ok   shellcheck found",
  "ok   gitleaks found",
  "ok   claude login (claude.ai)",
  "note write boundary: Edit and Write path deny only (the Bash sandbox check did not pass)",
  "ok   sandbox host: bwrap, socat, srt and user namespaces",
  "ok   linger: Linger=yes",
  "ok   devd binary on the session PATH is 9.9.9",
  "suggested slots: 2",
  "ok   GCE: not set up",
  "ok   Tailscale: not set up",
  "ok   plugin: not set up",
  "",
].join("\n");
const BEFORE_JSON =
  '{"ok":true,"version":"9.9.9","binary_on_path":true,"tools":{"git":"found","gh":"found","claude":"found","codex":"found","shellcheck":"found","gitleaks":"found"},"required_tools":["git","gh","claude","shellcheck","gitleaks"],"tool_failures":[],"claude_login":"found","write_boundary":"path-deny-only","sandbox_host":{"ok":true},"linger":"ok","devd_binary":"ok","hooks_loaded":"ok","cores":8,"suggested_slots":2,"projects":{},"not_set_up":["GCE","Tailscale","plugin"],"no_provider":[]}\n';

describe("devd doctor without machines or hq", () => {
  test("prints exactly the same report, as text and as JSON", async () => {
    for (const config of [undefined, {}, { projects: {} }]) {
      expect(await doctor({ config })).toEqual({ code: 0, out: BEFORE_TEXT });
      expect(await doctor({ config, args: ["--json"] })).toEqual({ code: 0, out: BEFORE_JSON });
    }
  });
});

describe("devd doctor: worker checks", () => {
  const hq = { host: "hq.tail.net", user: "me", key: "~/.ssh/hq" };
  const done = (stdout = "", exitCode = 0): Result<RunOutput, RunError> => ran(exitCode, stdout);

  /** A recording exec: ssh gets `ssh`, systemd-run gets `unit`. */
  function recorder(answers: {
    ssh?: Result<RunOutput, RunError>;
    unit?: Result<RunOutput, RunError>;
  }) {
    const calls: RunRequest[] = [];
    const exec: Exec = async (req) => {
      calls.push(req);
      if (req.cmd === "ssh" && req.args?.some((a) => a.includes("hq-store")))
        return ran(0, '{"ok":true,"value":{"session_id":null}}\n');
      return (req.cmd === "ssh" ? answers.ssh : answers.unit) ?? done();
    };
    return { calls, exec };
  }
  const SSH_OK = ran(0, "", "devd-remote-started\n");
  const MISSING_BOTH = "missing: devd\nmissing: claude\n";

  test("ssh to HQ goes through an sshTransport built from the hq block", async () => {
    const { calls, exec } = recorder({ ssh: SSH_OK });
    const res = await doctor({ config: { hq }, exec });
    const ssh = calls.filter(
      (c) => c.cmd === "ssh" && !c.args?.some((a) => a.includes("hq-store")),
    );
    expect(ssh).toHaveLength(1);
    expect(ssh[0]?.args?.slice(0, 2)).toEqual(["-i", "~/.ssh/hq"]);
    expect(ssh[0]?.args ?? []).toEqual(
      expect.arrayContaining([
        "IdentitiesOnly=yes",
        "BatchMode=yes",
        "StrictHostKeyChecking=accept-new",
        "ConnectTimeout=10",
        "me@hq.tail.net",
      ]),
    );
    expect(
      ssh[0]?.args?.some((a) => a.startsWith("UserKnownHostsFile=") && a.endsWith("/known_hosts")),
    ).toBe(true);
    expect(res.out).toContain("ok   worker: ssh to hq: ok\n");
    expect(res.code).toBe(0);
  });

  test("the probe unit runs systemd-run with a fresh unit name and the session environment", async () => {
    const { calls, exec } = recorder({ ssh: SSH_OK });
    await doctor({ config: { hq }, exec, env: { ONLY_IN_MY_SHELL: "1", ANTHROPIC_API_KEY: "k" } });
    await doctor({ config: { hq }, exec });
    const units = calls.filter((c) => c.cmd === "systemd-run");
    expect(units).toHaveLength(2);
    for (const u of units) {
      expect(u.args ?? []).toEqual(expect.arrayContaining(["--user", "--wait", "--collect"]));
      expect(u.env).not.toHaveProperty("ONLY_IN_MY_SHELL");
      expect(u.env).not.toHaveProperty("ANTHROPIC_API_KEY");
      expect(u.args ?? []).not.toContain("ONLY_IN_MY_SHELL");
      expect(u.env?.PATH?.split(":")[0]).toMatch(/\.local\/bin$/);
    }
    const names = units.map((u) => (u.args ?? [])[(u.args ?? []).indexOf("--unit") + 1]);
    expect(names[0]).toMatch(/^devd-doctor-[0-9a-f]+$/);
    expect(names[0]).not.toBe(names[1]);
  });

  test("the probe's missing lines are printed one by one, and doctor fails", async () => {
    const { exec } = recorder({ ssh: SSH_OK, unit: done(MISSING_BOTH, 1) });
    const res = await doctor({ config: { hq }, exec });
    expect(res.out).toMatch(/FAIL worker: session PATH: missing: devd \(fix: .*devd.*\)\n/);
    expect(res.out).toMatch(/FAIL worker: session PATH: missing: claude \(fix: .*claude.*\)\n/);
    expect(res.code).toBe(1);
    const one = await doctor({
      config: { hq },
      exec: recorder({ ssh: SSH_OK, unit: done("missing: claude\n", 1) }).exec,
    });
    expect(one.out).toContain("missing: claude");
    expect(one.out).not.toContain("missing: devd");
  });

  test("each of the three checks fails alone and prints its fix", async () => {
    const sshDown = await doctor({
      config: { hq },
      exec: recorder({ ssh: ran(255, "", "Permission denied (publickey).\n") }).exec,
    });
    expect(sshDown.out).toContain(
      "FAIL worker: ssh to hq: key-rejected (fix: install the public half of ~/.ssh/hq in HQ's authorized_keys)\n",
    );
    expect(sshDown.out).toContain("ok   worker: linger");
    expect(sshDown.out).toContain("ok   worker: session PATH: ok\n");
    expect(sshDown.code).toBe(1);

    const noLinger = await doctor({
      config: { hq },
      exec: recorder({ ssh: SSH_OK }).exec,
      probe: { linger: async () => "Linger=no\n" },
    });
    expect(noLinger.out).toContain(
      "FAIL worker: linger: Linger=no (fix: sudo loginctl enable-linger $USER)\n",
    );
    expect(noLinger.out).toContain("ok   worker: ssh to hq: ok\n");
    expect(noLinger.code).toBe(1);

    const noPath = await doctor({
      config: { hq },
      exec: recorder({ ssh: SSH_OK, unit: done(MISSING_BOTH, 1) }).exec,
    });
    expect(noPath.out).toContain("ok   worker: ssh to hq: ok\n");
    expect(noPath.out).toContain("ok   worker: linger");
    expect(noPath.code).toBe(1);
  });

  test("all passing prints ok for each, an hq block alone adds no machine lines", async () => {
    const res = await doctor({ config: { hq }, exec: recorder({ ssh: SSH_OK }).exec });
    expect(res.out).toContain("ok   worker: ssh to hq: ok\n");
    expect(res.out).toContain("ok   worker: linger: ok\n");
    expect(res.out).toContain("ok   worker: session PATH: ok\n");
    expect(res.out).not.toContain("machine ");
    expect(res.code).toBe(0);
  });

  test("a probe that cannot start reports it", async () => {
    const res = await doctor({
      config: { hq },
      exec: async (req) =>
        req.cmd === "ssh"
          ? SSH_OK
          : err({ kind: "spawn-failed", executable: "systemd-run", detail: "ENOENT" }),
    });
    expect(res.out).toContain("FAIL worker: session PATH: systemd-run did not start");
    expect(res.code).toBe(1);
  });
});

describe("devd doctor: HQ version", () => {
  const hq = { host: "hq.tail.net", user: "me", key: "~/.ssh/hq" };
  const exec: Exec = async (req) =>
    req.cmd === "ssh" ? ran(0, "", "devd-remote-started\n") : ran(0);
  const REFUSAL = `HQ speaks protocol ${HQ_PROTOCOL} schema ${LATEST_SCHEMA_VERSION}; this caller sent protocol 0`;
  const run = (world: HqWorld, args: string[] = []) =>
    doctor({ config: { hq }, transport: world, exec, args });

  test("a different protocol fails with HQ's refusal", async () => {
    const world = new HqWorld(new FakeClock(1));
    world.override = () => ({ DEVD_HQ_PROTOCOL: "0" });
    const res = await run(world);
    expect(res.out).toContain(`FAIL worker: hq_version: devd: refused: ${REFUSAL}`);
    expect(res.code).not.toBe(0);
  });

  test("matching versions are ok", async () => {
    const res = await run(new HqWorld(new FakeClock(1)));
    expect(res.out).toContain("ok   worker: hq_version: ok\n");
  });

  test("a worker outside a session still passes the version check over its key", async () => {
    const world = new HqWorld(new FakeClock(1));
    // HQ's entry point runs behind the forced command of the worker's key: SSH_ORIGINAL_COMMAND.
    world.workerKey = true;
    const res = await run(world);
    expect(res.out).toContain("ok   worker: hq_version: ok\n");
    expect(world.exitCodes).toEqual([0]);
    expect(world.replies).toEqual(['{"ok":true,"value":{"session_id":null}}\n']);
  });

  test("a different protocol is still HQ's refusal over the worker key", async () => {
    const world = new HqWorld(new FakeClock(1));
    world.workerKey = true;
    world.override = () => ({ DEVD_HQ_PROTOCOL: "0" });
    const res = await run(world);
    expect(res.out).toContain(`FAIL worker: hq_version: devd: refused: ${REFUSAL}`);
  });

  test("an HQ without the hq-store verb is older than the worker", async () => {
    const world = new HqWorld(new FakeClock(1));
    world.withoutHqStore = true;
    const res = await run(world);
    expect(res.out).toContain("FAIL worker: hq_version: HQ is older than this worker");
    expect(res.code).not.toBe(0);
  });

  test("--json holds worker.hq_version", async () => {
    const res = await run(new HqWorld(new FakeClock(1)), ["--json"]);
    expect(JSON.parse(res.out).worker.hq_version).toMatchObject({ ok: true });
  });
});
