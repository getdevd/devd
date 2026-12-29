import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import {
  localTransport,
  machineTransport,
  type SshDeps,
  sshTransport,
  type TransportError,
} from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const KEY = "/keys/id_ed25519";
const MACHINES = { vm1: { ssh: { host: "vm1.tail.net", user: "dev", key: KEY } } };

/** A recording process runner: the answers in order, then the last one again. */
function recorder(...answers: Result<RunOutput, RunError>[]) {
  const calls: RunRequest[] = [];
  const exec = async (req: RunRequest) => {
    calls.push(req);
    return answers[Math.min(calls.length, answers.length) - 1] ?? ran(0);
  };
  return { calls, exec };
}

function deps(
  exec: SshDeps["exec"],
  machines: SshDeps["machines"] = () => MACHINES,
  home = "/devd/home",
): SshDeps {
  const clock = new FakeClock();
  return { clock, logger: new MemoryLogger(clock), machines, home, exec };
}

/** The permission bits of a path, as an octal string such as "700". */
function mode(path: string): string {
  return (statSync(path).mode & 0o777).toString(8);
}

describe("sshTransport", () => {
  test("opens a direct connection when the local multiplex socket is read-only", async () => {
    const { calls, exec } = recorder(
      ran(
        255,
        "",
        "unix_listener: cannot bind to path /devd/home/ssh/test: Read-only file system\n",
      ),
      ran(0, "queued 1\n", "devd-remote-started\n"),
    );
    const transport = sshTransport(deps(exec));
    const result = await transport.exec("vm1", ["devd", "tell", "tl", "ready"], {
      // hygiene-allow real-deadline: the scripted transport receives a budget without real time passing.
      timeoutMs: 5000,
      stdin: "request\n",
    });
    expect(result.ok && result.value.stdout).toBe("queued 1\n");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).toContain("ControlMaster=auto");
    expect(calls[1]?.args).toContain("ControlPath=none");
    expect(calls[1]?.stdin).toBe("request\n");
  });

  test("never repeats a command that started even if it prints a socket error", async () => {
    const { calls, exec } = recorder(
      ran(
        255,
        "",
        "devd-remote-started\nunix_listener: cannot bind to path test: Read-only file system\n",
      ),
    );
    const result = await sshTransport(deps(exec)).exec("vm1", ["devd", "tell"], {
      // hygiene-allow real-deadline: the scripted transport receives a budget without real time passing.
      timeoutMs: 5000,
    });
    expect(result.ok && result.value.exitCode).toBe(255);
    expect(calls).toHaveLength(1);
  });

  test("starts ssh with every option, the key as given and the whole command as one word", async () => {
    const { calls, exec } = recorder(ran(0, "", "devd-remote-started\n"));
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    const res = await sshTransport(deps(exec)).exec("vm1", ["ls", "it's"], { timeoutMs: 5000 });
    expect(res.ok && res.value.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe("ssh");
    expect(calls[0]?.timeoutMs).toBe(5000);
    expect(calls[0]?.args).toEqual([
      "-i",
      KEY,
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      "UserKnownHostsFile=/devd/home/known_hosts",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ControlMaster=auto",
      "-o",
      "ControlPath=/devd/home/ssh/%C",
      "-o",
      "ControlPersist=60s",
      "dev@vm1.tail.net",
      "--",
      "printf 'devd-remote-started\\n' >&2; 'ls' 'it'\\''s'",
    ]);
  });

  test("the connection-sharing options come before the destination, the socket under <home>/ssh/", async () => {
    const { calls, exec } = recorder(ran(0, "", "devd-remote-started\n"));
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    await sshTransport(deps(exec)).exec("vm1", ["true"], { timeoutMs: 1000 });
    const args = calls[0]?.args ?? [];
    const dest = args.indexOf("dev@vm1.tail.net");
    expect(dest).toBeGreaterThan(0);
    const options = args.slice(0, dest).filter((_, i) => args[i - 1] === "-o");
    const control = options.filter((o) => o.startsWith("Control"));
    expect(control).toEqual([
      "ControlMaster=auto",
      "ControlPath=/devd/home/ssh/%C",
      "ControlPersist=60s",
    ]);
    expect(args.slice(dest).some((a) => a.startsWith("Control"))).toBe(false);
  });

  test("a process with a socket scope keeps its sockets in its own directory, made 0700", async () => {
    const { calls, exec } = recorder(ran(0, "", "devd-remote-started\n"));
    const env = { DEVD_SSH_SOCKET_SCOPE: "poll" };
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    const limit = { timeoutMs: 1000 };
    await sshTransport({ ...deps(exec), env }).exec("vm1", ["true"], limit);
    expect(calls[0]?.args).toContain("ControlPath=/devd/home/ssh/poll/%C");
    // A command with no scope does not share the scoped sockets.
    await sshTransport(deps(exec)).exec("vm1", ["true"], limit);
    expect(calls[1]?.args).toContain("ControlPath=/devd/home/ssh/%C");
    // The directory is made even when the test's temporary path is too long for a socket.
    const home = join(tempDir(), "home");
    await sshTransport({ ...deps(exec, () => MACHINES, home), env }).exec("vm1", ["true"], limit);
    expect(mode(join(home, "ssh", "poll"))).toBe("700");
    expect(mode(join(home, "ssh"))).toBe("700");
  });

  test("a socket scope that is not a plain name is not used", async () => {
    const { calls, exec } = recorder(ran(0, "", "devd-remote-started\n"));
    for (const bad of ["../x", "", "a/b", "A", "x".repeat(17)]) {
      const scoped = { ...deps(exec), env: { DEVD_SSH_SOCKET_SCOPE: bad } };
      // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
      await sshTransport(scoped).exec("vm1", ["true"], { timeoutMs: 1000 });
      expect(calls.at(-1)?.args).toContain("ControlPath=/devd/home/ssh/%C");
    }
  });

  test("a missing socket directory is made 0700 before ssh starts", async () => {
    const home = join(tempDir(), "home");
    let seen = "";
    const exec: SshDeps["exec"] = async () => {
      seen = mode(join(home, "ssh"));
      return ran(0, "", "devd-remote-started\n");
    };
    expect(existsSync(join(home, "ssh"))).toBe(false);
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    await sshTransport(deps(exec, () => MACHINES, home)).exec("vm1", ["true"], { timeoutMs: 1000 });
    expect(seen).toBe("700");
    expect(mode(join(home, "ssh"))).toBe("700");
  });

  test("under a umask that removes owner read, the made directory is still 0700", async () => {
    const home = tempDir();
    let seen = "";
    const exec: SshDeps["exec"] = async () => {
      seen = mode(join(home, "ssh"));
      return ran(0, "", "devd-remote-started\n");
    };
    const old = process.umask(0o477);
    try {
      const t = sshTransport(deps(exec, () => MACHINES, home));
      // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
      await t.exec("vm1", ["true"], { timeoutMs: 1000 });
    } finally {
      process.umask(old);
      // Lets the temp-dir cleanup read the directory when the check fails.
      if (existsSync(join(home, "ssh"))) chmodSync(join(home, "ssh"), 0o700);
    }
    expect(seen).toBe("700");
  });

  test("a home too long for the socket path turns connection sharing off", async () => {
    const { calls, exec } = recorder(ran(0, "", "devd-remote-started\n"));
    const home = `/${"h".repeat(41)}`;
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    await sshTransport(deps(exec, () => MACHINES, home)).exec("vm1", ["true"], { timeoutMs: 1000 });
    const args = calls[0]?.args ?? [];
    expect(args.filter((a) => a.startsWith("Control"))).toEqual(["ControlPath=none"]);
    expect(args).toContain("dev@vm1.tail.net");
  });

  test("the longest home that fits keeps the connection-sharing options", async () => {
    const { calls, exec } = recorder(ran(0, "", "devd-remote-started\n"));
    const home = `/${"h".repeat(40)}`;
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    await sshTransport(deps(exec, () => MACHINES, home)).exec("vm1", ["true"], { timeoutMs: 1000 });
    expect(calls[0]?.args).toContain(`ControlPath=${home}/ssh/%C`);
  });

  test("a scoped socket path that cannot fit turns sharing off; the longest that fits is kept", async () => {
    const { calls, exec } = recorder(ran(0, "", "devd-remote-started\n"));
    const env = { DEVD_SSH_SOCKET_SCOPE: "poll" };
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    const limit = { timeoutMs: 1000 };
    const long = `/${"h".repeat(36)}`;
    await sshTransport({ ...deps(exec, () => MACHINES, long), env }).exec("vm1", ["true"], limit);
    const args = calls[0]?.args ?? [];
    expect(args.filter((a) => a.startsWith("Control"))).toEqual(["ControlPath=none"]);
    const fits = `/${"h".repeat(35)}`;
    await sshTransport({ ...deps(exec, () => MACHINES, fits), env }).exec("vm1", ["true"], limit);
    expect(calls[1]?.args).toContain(`ControlPath=${fits}/ssh/poll/%C`);
  });

  test("an existing socket directory keeps its mode", async () => {
    const home = tempDir();
    const dir = join(home, "ssh");
    mkdirSync(dir);
    chmodSync(dir, 0o750);
    const { calls, exec } = recorder(ran(0, "", "devd-remote-started\n"));
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    await sshTransport(deps(exec, () => MACHINES, home)).exec("vm1", ["true"], { timeoutMs: 1000 });
    expect(calls).toHaveLength(1);
    expect(mode(dir)).toBe("750");
  });

  test("an hq-store input with quotes and braces reaches the remote shell as one word", async () => {
    const { calls, exec } = recorder(ran(0, "", "devd-remote-started\n"));
    const json = JSON.stringify({ text: `it's "x" $(id)` });
    const argv = ["devd", "hq-store", "testTell", json];
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    await sshTransport(deps(exec)).exec("vm1", argv, { timeoutMs: 1000 });
    const remote = calls[0]?.args?.at(-1);
    expect(remote).toBe(
      `printf 'devd-remote-started\\n' >&2; 'devd' 'hq-store' 'testTell' '{"text":"it'\\''s \\"x\\" $(id)"}'`,
    );
  });

  test("an unknown alias is unknown-machine and starts nothing", async () => {
    const { calls, exec } = recorder();
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    const res = await sshTransport(deps(exec)).exec("nope", ["true"], { timeoutMs: 1000 });
    expect(res).toEqual(err({ kind: "unknown-machine", machine: "nope" }));
    expect(calls).toEqual([]);
  });

  test("a machine added between two calls is used by the second", async () => {
    const { calls, exec } = recorder();
    let list: Record<string, { ssh: { host: string; user: string; key: string } }> = {};
    const t = sshTransport(deps(exec, () => list));
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    expect((await t.exec("vm1", ["true"], { timeoutMs: 1000 })).ok).toBe(false);
    list = MACHINES;
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    expect((await t.exec("vm1", ["true"], { timeoutMs: 1000 })).ok).toBe(true);
    expect(calls).toHaveLength(1);
  });

  test("an empty argv, an empty first word and a bad timeout are invalid-request and start nothing", async () => {
    const { calls, exec } = recorder();
    const t = sshTransport(deps(exec));
    const cases: [string[], number][] = [
      [[], 1000],
      [[""], 1000],
      [["true"], 0],
      [["true"], -1],
      [["true"], 1.5],
    ];
    for (const [argv, timeoutMs] of cases) {
      const res = await t.exec("vm1", argv, { timeoutMs });
      expect(!res.ok && res.error.kind).toBe("invalid-request");
    }
    expect(calls).toEqual([]);
  });

  test("a run() refusal maps to invalid-request or spawn-failed", async () => {
    const refusals: [RunError, TransportError["kind"]][] = [
      [{ kind: "no-timeout" }, "invalid-request"],
      [{ kind: "invalid-request", detail: "x" }, "invalid-request"],
      [{ kind: "spawn-failed", executable: "ssh", detail: "ENOENT" }, "spawn-failed"],
    ];
    for (const [refusal, kind] of refusals) {
      const res = await sshTransport(deps(recorder(err(refusal)).exec)).exec("vm1", ["true"], {
        // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
        timeoutMs: 1000,
      });
      expect(!res.ok && res.error.kind).toBe(kind);
    }
  });

  test("a timed-out run is timeout", async () => {
    const out = ok({ ...ran(0).value, timedOut: true, exitCode: null });
    const res = await sshTransport(deps(recorder(out).exec)).exec("vm1", ["sleep", "9"], {
      // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
      timeoutMs: 1000,
    });
    // hygiene-allow real-deadline: an expected value, not a wait.
    expect(res).toEqual(err({ kind: "timeout", timeoutMs: 1000 }));
  });

  test("exit 255 without the marker is ssh's own failure; with it, the command's own exit", async () => {
    const kinds: [string, TransportError["kind"]][] = [
      ["Permission denied (publickey).\n", "key-rejected"],
      ["REMOTE HOST IDENTIFICATION HAS CHANGED!\n", "host-key-changed"],
      ["ssh: connect to host x: Connection timed out\n", "unreachable"],
      ["Bad owner or permissions on /x/config\n", "unreachable"],
      ["warning first\nPermission denied (password).\n", "key-rejected"],
    ];
    for (const [stderr, kind] of kinds) {
      const res = await sshTransport(deps(recorder(ran(255, "", stderr)).exec)).exec(
        "vm1",
        ["true"],
        // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
        { timeoutMs: 1000 },
      );
      expect(!res.ok && res.error.kind).toBe(kind);
    }
    for (const silent of ["", " \n"]) {
      const res = await sshTransport(deps(recorder(ran(255, "", silent)).exec)).exec(
        "vm1",
        ["true"],
        // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
        { timeoutMs: 1000 },
      );
      expect(res).toEqual(
        err({ kind: "unreachable", detail: "ssh exited 255 and printed no message" }),
      );
    }
    const own = await sshTransport(
      deps(recorder(ran(255, "", "devd-remote-started\nboom\n")).exec),
      // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    ).exec("vm1", ["true"], { timeoutMs: 1000 });
    expect(own.ok && [own.value.exitCode, own.value.stderr]).toEqual([255, "boom\n"]);
  });
});

describe("localTransport and machineTransport", () => {
  test("hq runs the argv as it is and never starts ssh", async () => {
    const { calls, exec } = recorder();
    const t = machineTransport(deps(exec));
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    await t.exec("hq", ["echo", "a b"], { timeoutMs: 1000, stdin: "in" });
    expect(calls.map((c) => [c.cmd, c.args, c.stdin])).toEqual([["echo", ["a b"], "in"]]);
  });

  test("a run() refusal maps the same way", async () => {
    const t = localTransport(
      deps(recorder(err({ kind: "spawn-failed", executable: "x", detail: "d" })).exec),
    );
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    const res = await t.exec("hq", ["x"], { timeoutMs: 1000 });
    expect(!res.ok && res.error.kind).toBe("spawn-failed");
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    const empty = await t.exec("hq", [], { timeoutMs: 1000 });
    expect(!empty.ok && empty.error.kind).toBe("invalid-request");
  });

  test("a non-zero exit is an ok result", async () => {
    const res = await localTransport(deps(recorder(ran(7)).exec)).exec("hq", ["false"], {
      // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
      timeoutMs: 1000,
    });
    expect(res.ok && res.value.exitCode).toBe(7);
  });

  test("an alias with no entry is unknown-machine and starts nothing", async () => {
    const { calls, exec } = recorder();
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    const res = await machineTransport(deps(exec)).exec("nope", ["true"], { timeoutMs: 1000 });
    expect(!res.ok && res.error.kind).toBe("unknown-machine");
    expect(calls).toEqual([]);
  });
});

describe("transport cancellation", () => {
  test("pre-aborted local and ssh calls start no child", async () => {
    const controller = new AbortController();
    controller.abort();
    const r = recorder(ran(0));
    const d = deps(r.exec, () => MACHINES, tempDir());
    for (const transport of [localTransport(d), sshTransport(d)]) {
      expect(
        // hygiene-allow real-deadline: pre-abort is checked before the fake executor.
        (await transport.exec("vm1", ["true"], { timeoutMs: 500, signal: controller.signal })).ok,
      ).toBe(false);
    }
    expect(r.calls).toHaveLength(0);
  });

  test("local and ssh children receive abort and settle before returning", async () => {
    for (const make of [localTransport, sshTransport]) {
      const controller = new AbortController();
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      let settled = false;
      const exec: NonNullable<SshDeps["exec"]> = async (_req, d) => {
        markEntered();
        await new Promise<void>((resolve) =>
          d.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        settled = true;
        return ran(0);
      };
      const pending = make(deps(exec, () => MACHINES, tempDir())).exec("vm1", ["true"], {
        // hygiene-allow real-deadline: the fake executor waits only for the explicit abort.
        timeoutMs: 500,
        signal: controller.signal,
      });
      try {
        await entered;
      } finally {
        controller.abort();
        expect((await pending).ok).toBe(false);
      }
      expect(settled).toBe(true);
    }
  });
});
