import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Result } from "../../../src/core/result.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Answer = Partial<RunOutput> | "spawn-error";

function setup(
  opts: {
    platform?: string;
    which?: string | null;
    path?: string;
    answers?: Record<string, Answer>;
    /** The owner transport of the config; `none` writes no config file. Default: a URL. */
    transport?: "url" | "none";
  } = {},
) {
  const home = tempDir();
  if (opts.transport !== "none") {
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ owner_push: { transport_url: "http://owner.test" } }),
    );
  }
  const requests: RunRequest[] = [];
  const env: Record<string, string> = { HOME: home, PATH: opts.path ?? "/opt/bin:/usr/bin" };
  const which = opts.which === undefined ? "/opt/bin/devd" : opts.which;
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env,
      cwd: "/nonexistent",
      out: (t: string) => {
        out += t;
      },
      err: (t: string) => {
        err += t;
      },
      which: () => which,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      probe: fakeProbe({ platform: opts.platform ?? "linux" }),
      exec: async (req: RunRequest): Promise<Result<RunOutput, RunError>> => {
        requests.push(req);
        const key = (req.args ?? []).slice(1, 2).join("");
        const a = opts.answers?.[key];
        if (a === "spawn-error") {
          return {
            ok: false,
            error: { kind: "spawn-failed", executable: "systemctl", detail: "ENOENT" },
          };
        }
        return ok({
          pid: 1,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: 1,
          ...a,
        });
      },
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  const dir = join(home, ".config", "systemd", "user");
  const read = (f: string) =>
    existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : `missing ${f}`;
  const args = () => requests.map((r) => r.args);
  return { home, dir, env, cli, requests, read, args };
}

const RELOAD = ["--user", "daemon-reload"];
const ENABLE = ["--user", "enable", "--now", "devd-poll.timer", "devd-tick-check.timer"];
const RESTART = ["--user", "restart", "devd-poll.timer", "devd-tick-check.timer"];
const DISABLE = ["--user", "disable", "--now", "devd-poll.timer", "devd-tick-check.timer"];
const LISTEN_ENABLE = ["--user", "enable", "devd-owner-listen.service"];
const LISTEN_RESTART = ["--user", "restart", "devd-owner-listen.service"];
const LISTEN_DISABLE = ["--user", "disable", "--now", "devd-owner-listen.service"];

describe("devd poll --install", () => {
  test("writes the units and enables the timer", async () => {
    const s = setup();
    const res = await s.cli(["poll", "--install"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("installed");
    const service = s.read("devd-poll.service");
    expect(service).toContain("ExecStart=/opt/bin/devd poll");
    expect(service).toContain("Type=oneshot");
    // The poll's shared ssh connections die with it, so it keeps them to itself.
    expect(service).toContain("\nEnvironment=DEVD_SSH_SOCKET_SCOPE=poll\n");
    expect(service).not.toContain("KillMode");
    expect(service).toContain("EnvironmentFile=-%h/.devd/poll.env");
    expect(service).toContain("Environment=PATH=/opt/bin:/usr/bin");
    const timer = s.read("devd-poll.timer");
    expect(timer).toContain("OnBootSec=60");
    expect(timer).toContain("OnUnitActiveSec=60");
    expect(timer).toContain("WantedBy=timers.target");
    expect(s.args()).toEqual([RELOAD, ENABLE, RESTART, LISTEN_ENABLE, LISTEN_RESTART]);
    const listen = s.read("devd-owner-listen.service");
    expect(listen).toContain("ExecStart=/opt/bin/devd poll --listen");
    expect(listen).toContain("Restart=always");
    expect(listen).toContain("RestartSec=2");
    expect(listen).toContain("WantedBy=default.target");
    expect(s.requests.every((r) => r.cmd === "systemctl" && r.timeoutMs === 30000)).toBe(true);
    expect(
      (existsSync(s.dir) ? readdirSync(s.dir) : []).filter((f) => f.includes(".tmp-")),
    ).toEqual([]);
  });

  test("twice gives the same files and ten requests", async () => {
    const s = setup();
    await s.cli(["poll", "--install"]);
    const before = [s.read("devd-poll.service"), s.read("devd-poll.timer")];
    expect((await s.cli(["poll", "--install"])).code).toBe(0);
    expect([s.read("devd-poll.service"), s.read("devd-poll.timer")]).toEqual(before);
    expect(s.requests).toHaveLength(10);
  });

  test("writes TimeoutStartSec=180 in the service drop-in, and a rerun leaves it unchanged", async () => {
    const s = setup();
    await s.cli(["poll", "--install"]);
    const file = join(s.dir, "devd-poll.service.d", "timeout.conf");
    expect(s.read("devd-poll.service.d/timeout.conf")).toBe("[Service]\nTimeoutStartSec=180\n");
    const before = statSync(file);
    expect((await s.cli(["poll", "--install"])).code).toBe(0);
    const after = statSync(file);
    expect(readFileSync(file, "utf8")).toBe("[Service]\nTimeoutStartSec=180\n");
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  test("replaces a drop-in with other content", async () => {
    const s = setup();
    const dropIn = join(s.dir, "devd-poll.service.d");
    mkdirSync(dropIn, { recursive: true });
    writeFileSync(join(dropIn, "timeout.conf"), "[Service]\nTimeoutStartSec=90\n");
    await s.cli(["poll", "--install"]);
    expect(readFileSync(join(dropIn, "timeout.conf"), "utf8")).toContain("TimeoutStartSec=180");
  });

  test("works with no config file", async () => {
    const s = setup({ transport: "none" });
    expect((await s.cli(["poll", "--install"])).code).toBe(0);
  });

  test("refuses on another platform and writes nothing", async () => {
    for (const flag of ["--install", "--uninstall"]) {
      const s = setup({ platform: "freebsd" });
      const res = await s.cli(["poll", flag]);
      expect(res.code).toBe(1);
      expect(res.err).toContain("only Linux");
      expect(s.requests).toHaveLength(0);
      expect(existsSync(join(s.home, ".config", "systemd"))).toBe(false);
    }
  });

  test("refuses unsafe paths and a missing devd", async () => {
    const cases: [Parameters<typeof setup>[0], string][] = [
      [{ which: "/opt/my bin/devd" }, "cannot hold safely"],
      [{ path: "/opt/%h:/usr/bin" }, "cannot hold safely"],
      [{ path: "/opt/a b:/usr/bin" }, "cannot hold safely"],
      [{ which: "./bin/devd" }, "not an absolute path"],
      [{ which: null }, "not on PATH"],
    ];
    for (const [opts, text] of cases) {
      const s = setup(opts);
      const res = await s.cli(["poll", "--install"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain(text);
      expect(s.requests).toHaveLength(0);
      expect(existsSync(join(s.home, ".config"))).toBe(false);
    }
  });

  test("a failing enable prints its stderr", async () => {
    const s = setup({ answers: { enable: { exitCode: 1, stderr: "Failed to connect to bus\n" } } });
    const res = await s.cli(["poll", "--install"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("Failed to connect to bus");
  });

  test("a spawn error or timeout on daemon-reload stops there", async () => {
    const answers: Answer[] = ["spawn-error", { timedOut: true, exitCode: null }];
    for (const a of answers) {
      const s = setup({ answers: { "daemon-reload": a } });
      const res = await s.cli(["poll", "--install"]);
      expect(res.code).toBe(1);
      expect(s.requests).toHaveLength(1);
    }
  });
});

const connection = (key: string) => ({
  kind: "linear",
  workspace: "w",
  team: "T",
  api_key_env: key,
  states: { ready: "Ready", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});
const TWO = { a: connection("A_KEY"), b: connection("B_KEY") };

/** A temp home with a config of the given connections and, optionally, a poll.env. */
function withKeys(connections: Record<string, unknown>, pollEnv?: string) {
  const s = setup();
  const devd = join(s.home, ".devd");
  mkdirSync(devd, { recursive: true });
  writeFileSync(join(devd, "config.json"), JSON.stringify({ connections }));
  if (pollEnv !== undefined) writeFileSync(join(devd, "poll.env"), pollEnv);
  return { ...s, pollEnvPath: join(devd, "poll.env") };
}

const warnings = (err: string) => err.split("\n").filter((l) => l.includes("warning:"));

describe("devd poll --install key warning", () => {
  test("warns once for the key the file lacks, without any value", async () => {
    const s = withKeys(TWO, "A_KEY=secret\n");
    for (const shell of [false, true]) {
      if (shell) s.env.B_KEY = "shellsecret";
      const res = await s.cli(["poll", "--install"]);
      expect(res.code).toBe(0);
      expect(res.out).toContain("installed:");
      const lines = warnings(res.err);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("B_KEY");
      expect(lines[0]).toContain("connection b");
      expect(lines[0]).toContain(s.pollEnvPath);
      expect(res.out + res.err).not.toContain("secret");
    }
  });

  test("warns per connection with no file, and not at all when both keys are set", async () => {
    const none = await withKeys(TWO).cli(["poll", "--install"]);
    expect(none.code).toBe(0);
    const lines = warnings(none.err);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("A_KEY");
    expect(lines[1]).toContain("B_KEY");
    const both = await withKeys(TWO, "A_KEY=x\nB_KEY=y\n").cli(["poll", "--install"]);
    expect(both.code).toBe(0);
    expect(both.err).toBe("");
  });

  test("an empty, commented, exported or indented line does not set the key", async () => {
    for (const line of ["A_KEY=", "# A_KEY=x", "export A_KEY=x", " A_KEY=x"]) {
      const s = withKeys({ a: connection("A_KEY") }, `${line}\n`);
      const res = await s.cli(["poll", "--install"]);
      expect(res.code).toBe(0);
      const lines = warnings(res.err);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("A_KEY");
    }
  });

  test("a quoted value counts as set", async () => {
    const s = withKeys({ a: connection("A_KEY") }, 'A_KEY="x"\n');
    expect((await s.cli(["poll", "--install"])).err).toBe("");
  });

  test("a config that is not JSON gives one config line and still installs", async () => {
    const s = setup();
    mkdirSync(join(s.home, ".devd"), { recursive: true });
    writeFileSync(join(s.home, ".devd", "config.json"), "not json");
    const res = await s.cli(["poll", "--install"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("installed:");
    expect(warnings(res.err)).toHaveLength(1);
    expect(res.err).toContain("warning: config not read:");
  });

  test("a config with no connections gives no warning", async () => {
    const res = await withKeys({}).cli(["poll", "--install"]);
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
  });
});

describe("devd poll --uninstall", () => {
  test("disables, removes the files and reloads", async () => {
    const s = setup();
    await s.cli(["poll", "--install"]);
    s.requests.length = 0;
    const res = await s.cli(["poll", "--uninstall"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("removed devd-poll.timer");
    expect(s.args()).toEqual([DISABLE, LISTEN_DISABLE, RELOAD]);
    expect(existsSync(join(s.dir, "devd-poll.service"))).toBe(false);
    expect(existsSync(join(s.dir, "devd-poll.timer"))).toBe(false);
    expect(existsSync(join(s.dir, "devd-owner-listen.service"))).toBe(false);
  });

  test("removes the timeout drop-in it wrote and keeps a drop-in of the user", async () => {
    const s = setup();
    await s.cli(["poll", "--install"]);
    const dropIn = join(s.dir, "devd-poll.service.d");
    expect(existsSync(join(dropIn, "timeout.conf"))).toBe(true);
    mkdirSync(dropIn, { recursive: true });
    writeFileSync(join(dropIn, "mine.conf"), "[Service]\nNice=5\n");
    expect((await s.cli(["poll", "--uninstall"])).code).toBe(0);
    expect(existsSync(join(dropIn, "timeout.conf"))).toBe(false);
    expect(readFileSync(join(dropIn, "mine.conf"), "utf8")).toBe("[Service]\nNice=5\n");
    // With nothing else in it, the directory goes too.
    const other = setup();
    await other.cli(["poll", "--install"]);
    await other.cli(["poll", "--uninstall"]);
    expect(existsSync(join(other.dir, "devd-poll.service.d"))).toBe(false);
  });

  test("a failing disable keeps the files and does not reload", async () => {
    const s = setup({ answers: { disable: { exitCode: 1, stderr: "boom" } } });
    await s.cli(["poll", "--install"]);
    s.requests.length = 0;
    const res = await s.cli(["poll", "--uninstall"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("boom");
    expect(existsSync(join(s.dir, "devd-poll.service"))).toBe(true);
    expect(existsSync(join(s.dir, "devd-poll.timer"))).toBe(true);
    expect(s.args()).toEqual([DISABLE]);
  });

  test("with nothing installed it only reloads", async () => {
    const s = setup();
    expect((await s.cli(["poll", "--uninstall"])).code).toBe(0);
    expect(s.args()).toEqual([RELOAD]);
  });
});

describe("devd poll flag parsing", () => {
  test("bad flags are usage errors with no request", async () => {
    for (const argv of [
      ["poll", "--install", "--uninstall"],
      ["poll", "--nope"],
      ["poll", "extra"],
    ]) {
      const s = setup();
      const res = await s.cli(argv);
      expect(res.code).toBe(2);
      expect(res.err).toContain("usage: devd poll");
      expect(s.requests).toHaveLength(0);
    }
  });
});

describe("devd poll --install: the owner listener unit", () => {
  const LISTEN_FILE = "devd-owner-listen.service";
  const listenCalls = (s: ReturnType<typeof setup>) =>
    s.args().filter((a) => a?.includes("devd-owner-listen.service"));
  /** An install over a unit file that an earlier install wrote. */
  async function withOldUnit(opts: Parameters<typeof setup>[0] = {}) {
    const s = setup({ transport: "none", ...opts });
    mkdirSync(s.dir, { recursive: true });
    writeFileSync(join(s.dir, LISTEN_FILE), "[Unit]\nDescription=old listener\n");
    return s;
  }

  test("with no transport and no unit file, writes no listener file and makes no listen call", async () => {
    const s = setup({ transport: "none" });
    const res = await s.cli(["poll", "--install"]);
    expect(res.code).toBe(0);
    expect(existsSync(join(s.dir, LISTEN_FILE))).toBe(false);
    expect(listenCalls(s)).toEqual([]);
    expect(s.args()).toEqual([RELOAD, ENABLE, RESTART]);
  });

  test("with no transport and a unit file, disables it, removes it, then reloads", async () => {
    const s = await withOldUnit();
    const res = await s.cli(["poll", "--install"]);
    expect(res.code).toBe(0);
    expect(s.args().slice(0, 2)).toEqual([LISTEN_DISABLE, RELOAD]);
    expect(listenCalls(s)).toEqual([LISTEN_DISABLE]);
    expect(existsSync(join(s.dir, LISTEN_FILE))).toBe(false);
  });

  test("a failing disable exits non-zero, prints the error and keeps the unit file", async () => {
    const s = await withOldUnit({
      answers: { disable: { exitCode: 1, stderr: "Failed to disable unit\n" } },
    });
    const res = await s.cli(["poll", "--install"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("Failed to disable unit");
    expect(existsSync(join(s.dir, LISTEN_FILE))).toBe(true);
  });

  test("a failing daemon-reload after the disable exits non-zero and prints the error", async () => {
    const s = await withOldUnit({
      answers: { "daemon-reload": { exitCode: 1, stderr: "Failed to reload\n" } },
    });
    const res = await s.cli(["poll", "--install"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("Failed to reload");
    expect(existsSync(join(s.dir, LISTEN_FILE))).toBe(false);
  });

  test("with a transport, writes a unit without Telegram, enables it and restarts it", async () => {
    const s = setup();
    const res = await s.cli(["poll", "--install"]);
    expect(res.code).toBe(0);
    const unit = s.read(LISTEN_FILE);
    expect(unit).toContain("Description=devd owner transport listener");
    expect(unit).not.toContain("Telegram");
    expect(listenCalls(s)).toEqual([LISTEN_ENABLE, LISTEN_RESTART]);
  });

  test("a second install with no transport writes no listener file and makes no listen call", async () => {
    for (const first of ["none", "old"]) {
      const s = first === "old" ? await withOldUnit() : setup({ transport: "none" });
      await s.cli(["poll", "--install"]);
      s.requests.length = 0;
      const res = await s.cli(["poll", "--install"]);
      expect(res.code).toBe(0);
      expect(existsSync(join(s.dir, LISTEN_FILE))).toBe(false);
      expect(listenCalls(s)).toEqual([]);
      expect(s.args()).toEqual([RELOAD, ENABLE, RESTART]);
    }
  });

  test("a second install with a transport keeps the unit file and restarts the listener", async () => {
    const s = setup();
    await s.cli(["poll", "--install"]);
    const before = readFileSync(join(s.dir, LISTEN_FILE));
    s.requests.length = 0;
    const res = await s.cli(["poll", "--install"]);
    expect(res.code).toBe(0);
    expect(readFileSync(join(s.dir, LISTEN_FILE)).equals(before)).toBe(true);
    expect(listenCalls(s)).toEqual([LISTEN_ENABLE, LISTEN_RESTART]);
    expect(s.args()).toEqual([RELOAD, ENABLE, RESTART, LISTEN_ENABLE, LISTEN_RESTART]);
  });
});

describe("devd poll --install: app values", () => {
  const APP = { client_id_env: "APP_ID", client_secret_env: "APP_SECRET" };
  const withApp = { a: { ...connection("A_KEY"), app: APP } };

  test("absent values give one warning naming the connection and both variables", async () => {
    const res = await withKeys(withApp, "A_KEY=k\n").cli(["poll", "--install"]);
    expect(res.code).toBe(0);
    const lines = res.err.split("\n").filter((l) => l.includes("app values"));
    expect(lines).toHaveLength(1);
    for (const word of ["connection a", "APP_ID", "APP_SECRET"]) expect(lines[0]).toContain(word);
    expect(res.err).not.toContain("will not see");
  });

  test("present values give no warning", async () => {
    const res = await withKeys(withApp, "A_KEY=k\nAPP_ID=i\nAPP_SECRET=s\n").cli([
      "poll",
      "--install",
    ]);
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
  });
});
