import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { RunOutput } from "../../../src/core/run.ts";
import { run } from "../../../src/core/run.ts";
import { sshTransport, type Transport } from "../../../src/remote/transport.ts";
import { childEnv, realDeps, recordChild, withPath } from "../../helpers/env.ts";
import { pollUntil, realClock, waitForFile } from "../../helpers/race.ts";
import { lastingTempDir, tempDir, tmuxTempDir } from "../../helpers/tmp.ts";
import { stopSshd } from "./sshd-stop.ts";

/**
 * The transport against a real sshd on localhost, started unprivileged from a temp config.
 * sshd then accepts only the user running the test, which is the user the transport logs in as.
 */
const SSHD = "/usr/sbin/sshd";
const SSH = "/usr/bin/ssh";
const KEYGEN = "/usr/bin/ssh-keygen";
const missing = [SSHD, SSH, KEYGEN].filter((p) => !existsSync(p));
const USER = userInfo().username;
const HOST = "127.0.0.1";
/** The transport limit the check uses; a call that reaches it fails the test as a timeout. */
const LIMIT_MS = 10_000;
/** A call that takes longer than this, though it succeeds, fails the check. */
const CALL_MS = 5_000;
const BUDGET = 30_000;

/** A port that nothing listens on when this returns. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, HOST, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Made once for the file: the server outlives each test, and tempDir() is removed after one. */
const lasting = (prefix: string) => lastingTempDir(prefix, () => {});
const env = childEnv(lasting("devd-sshd-env-"));
const fixtureDeps = realDeps(env);

async function sh(cmd: string, args: string[]): Promise<RunOutput> {
  const res = await run(
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    { cmd, args, purpose: "test: sshd fixture", timeoutMs: 10_000, env },
    { clock: fixtureDeps.clock, logger: fixtureDeps.logger, onSpawn: recordChild },
  );
  if (!res.ok) throw new Error(`${cmd} did not start: ${res.error.kind}`);
  return res.value;
}

async function keyPair(dir: string, name: string): Promise<string> {
  const key = join(dir, name);
  const out = await sh(KEYGEN, ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", key]);
  if (out.exitCode !== 0) throw new Error(`ssh-keygen failed: ${out.stderr}`);
  return key;
}

/** The started sshd: its port, log file and the key it accepts. */
type Server = { dir: string; port: number; log: string; key: string; pid: number };

async function startSshd(): Promise<Server> {
  const root = lasting("devd-sshd-");
  const hostKey = await keyPair(root, "host");
  const key = await keyPair(root, "client");
  const authorized = join(root, "authorized_keys");
  writeFileSync(authorized, readFileSync(`${key}.pub`));
  chmodSync(authorized, 0o600);
  const port = await freePort();
  const log = join(root, "sshd.log");
  const pidFile = join(root, "sshd.pid");
  const config = join(root, "sshd_config");
  writeFileSync(
    config,
    [
      `HostKey ${hostKey}`,
      `AuthorizedKeysFile ${authorized}`,
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "UsePAM no",
      "StrictModes no",
      `PidFile ${pidFile}`,
      "LogLevel VERBOSE",
      `ListenAddress ${HOST}`,
      "",
    ].join("\n"),
  );
  // Without -D sshd listens, writes its pid file and detaches, so run() returns at once.
  const out = await sh(SSHD, ["-f", config, "-p", String(port), "-E", log]);
  if (out.exitCode !== 0) throw new Error(`sshd did not start: ${out.stderr}`);
  await waitForFile(pidFile, 5_000);
  return { dir: root, port, log, key, pid: Number(readFileSync(pidFile, "utf8")) };
}

/**
 * An `ssh` on PATH that adds only the port and an empty user config: every other argument is
 * the transport's own. The real ssh is started by its fixed path.
 */
function sshOnPort(port: number): Record<string, string> {
  const bin = join(tempDir("devd-sshbin-"), "bin");
  mkdirSync(bin);
  const wrapper = join(bin, "ssh");
  writeFileSync(wrapper, `#!/bin/sh\nexec ${SSH} -F /dev/null -p ${port} "$@"\n`);
  chmodSync(wrapper, 0o755);
  return { ...env, PATH: withPath(bin) };
}

/**
 * A fresh transport home, so no master of another case is reused. The socket path must stay
 * under the 104-byte limit with ssh's 17-byte temporary suffix, so the home is short.
 */
function transport(port: number, key: string): { t: Transport; home: string } {
  const home = tmuxTempDir();
  homes.push({ home, port });
  const machines = () => ({ w: { ssh: { host: HOST, user: USER, key } } });
  return { t: sshTransport({ ...realDeps(sshOnPort(port)), machines, home }), home };
}

const homes: { home: string; port: number }[] = [];

/** Ends every master the test started; its home is removed after the test. */
async function endMasters(): Promise<void> {
  for (const { home, port } of homes.splice(0)) await control("exit", home, port);
}

/** The test body, then its masters ended whether it passed or not. */
function withMasters(body: () => Promise<void>): () => Promise<void> {
  return async () => {
    try {
      await body();
    } finally {
      await endMasters();
    }
  };
}

/** `ssh -O <op>` against the master of `home`. */
function control(op: "check" | "exit", home: string, port: number): Promise<RunOutput> {
  return sh(SSH, [
    "-F",
    "/dev/null",
    "-p",
    String(port),
    "-O",
    op,
    "-o",
    `ControlPath=${join(home, "ssh", "%C")}`,
    `${USER}@${HOST}`,
  ]);
}

function acceptedLogins(log: string): number {
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.startsWith("Accepted publickey")).length;
}

async function ok0(t: Transport, argv: string[]): Promise<RunOutput> {
  const res = await t.exec("w", argv, { timeoutMs: LIMIT_MS });
  if (!res.ok) throw new Error(`transport error: ${res.error.kind}`);
  return res.value;
}

const reason = `needs ${missing.join(", ")}`;
describe.skipIf(missing.length > 0)(
  `sshTransport against a real sshd${missing.length > 0 ? ` (skipped: ${reason})` : ""}`,
  () => {
    let server: Server | undefined;
    const up = (): Server => {
      if (server === undefined) throw new Error("sshd did not start");
      return server;
    };

    beforeAll(async () => {
      server = await startSshd();
    });

    // sshd detaches, so stop it and wait until it has exited before its directory is removed:
    // under load it can still write there. The directory is removed only once the exit is confirmed.
    afterAll(async () => {
      if (server === undefined || server.pid <= 1) return;
      const { pid, dir } = server;
      await stopSshd({
        signal: (sig) => process.kill(pid, sig),
        gone: () => gone(pid),
        now: () => realClock.now(),
        sleep: (ms) => realClock.sleep(ms),
        remove: () => rmSync(dir, { recursive: true, force: true }),
      });
    });

    test(
      "two calls share one login, and a remote exit 255 is the command's own",
      withMasters(async () => {
        const srv = up();
        const { t, home } = transport(srv.port, srv.key);
        const before = acceptedLogins(srv.log);
        const first = await ok0(t, ["true"]);
        expect([first.exitCode, first.durationMs < CALL_MS]).toEqual([0, true]);
        expect((await control("check", home, srv.port)).exitCode).toBe(0);
        const second = await ok0(t, ["true"]);
        expect([second.exitCode, second.durationMs < CALL_MS]).toEqual([0, true]);
        expect(second.stderr).toBe("");
        expect(acceptedLogins(srv.log) - before).toBe(1);
        const own = await ok0(t, ["sh", "-c", "echo boom >&2; exit 255"]);
        expect([own.exitCode, own.stderr]).toEqual([255, "boom\n"]);
        expect(acceptedLogins(srv.log) - before).toBe(1);
      }),
      BUDGET,
    );

    test.skipIf(process.getuid?.() === 0)(
      "a read-only socket directory still delivers one remote command",
      withMasters(async () => {
        const srv = up();
        const { t, home } = transport(srv.port, srv.key);
        const socketDir = join(home, "ssh");
        const receipt = join(home, "received");
        mkdirSync(socketDir, { mode: 0o500 });
        try {
          const command = await ok0(t, ["sh", "-c", 'echo received >> "$1"', "sh", receipt]);
          expect(command.exitCode).toBe(0);
          expect(readFileSync(receipt, "utf8")).toBe("received\n");
          expect(readdirSync(socketDir)).toEqual([]);
        } finally {
          chmodSync(socketDir, 0o700);
        }
      }),
      BUDGET,
    );

    test(
      "a socket left by a master that is gone does not fail the next call",
      withMasters(async () => {
        const srv = up();
        const { t, home } = transport(srv.port, srv.key);
        expect((await ok0(t, ["true"])).exitCode).toBe(0);
        const check = await control("check", home, srv.port);
        const pid = Number(/pid=(\d+)/.exec(check.stderr)?.[1] ?? "0");
        expect(pid).toBeGreaterThan(1);
        process.kill(pid, "SIGKILL");
        expect(await pollUntil(() => gone(pid), 5_000)).toBe(true);
        // The socket file is still there, with nothing listening on it.
        expect(readdirSync(join(home, "ssh"))).toHaveLength(1);
        expect((await ok0(t, ["true"])).exitCode).toBe(0);
      }),
      BUDGET,
    );

    test(
      "with no live master, exit 255 without the marker keeps its reading",
      withMasters(async () => {
        const srv = up();
        const otherKey = await keyPair(tempDir("devd-sshkey-"), "other");
        const refused = await transport(srv.port, otherKey).t.exec("w", ["true"], {
          timeoutMs: LIMIT_MS,
        });
        expect(!refused.ok && refused.error.kind).toBe("key-rejected");

        const changed = transport(srv.port, srv.key);
        const wrongHost = await keyPair(tempDir("devd-sshkey-"), "wrong");
        const pub = readFileSync(`${wrongHost}.pub`, "utf8").split(" ").slice(0, 2).join(" ");
        writeFileSync(join(changed.home, "known_hosts"), `[${HOST}]:${srv.port} ${pub}\n`);
        const hostRes = await changed.t.exec("w", ["true"], { timeoutMs: LIMIT_MS });
        expect(!hostRes.ok && hostRes.error.kind).toBe("host-key-changed");

        const closed = await freePort();
        const down = await transport(closed, srv.key).t.exec("w", ["true"], {
          timeoutMs: LIMIT_MS,
        });
        expect(!down.ok && down.error.kind).toBe("unreachable");
      }),
      BUDGET,
    );
  },
);

/** True once the process has ended; an exited child that no one has reaped yet counts as ended. */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "ESRCH";
  }
  try {
    // The state is the first field after the command name, which is in parentheses.
    return /^\d+ \(.*\) Z /s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}
