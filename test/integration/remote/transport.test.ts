import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import {
  localTransport,
  machineTransport,
  type SshDeps,
  sshTransport,
  type Transport,
  type TransportError,
} from "../../../src/remote/transport.ts";
import { childEnv, realDeps, withPath } from "../../helpers/env.ts";
import { awaitMarker, killByMarker } from "../../helpers/proc.ts";
import { turn, waitForFile, withDeadline } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const KEY = "/keys/id_ed25519";
const MACHINES = { vm1: { ssh: { host: "vm1.tail.net", user: "dev", key: KEY } } };
/** One stub ssh start, one remote command, and the time to end and reap them. */
const BUDGET = 15_000;
/**
 * The hanging stubs' waits, each a bound on a failure only. The longest chain any one test
 * makes (the post-exec cleanup test): readiness 5 s, exec 5 s, cleanup 3 s, answer 5 s, then
 * on failure cleanup 3 s and the final cleanup wait 3 s, 24 s in all. A `ps` call counts in
 * its cleanup wait.
 */
const READY_MS = 5_000;
const ANSWER_MS = 5_000;
const CLEANUP_MS = 3_000;
const EXEC_MS = 5_000;
const HANG_BUDGET = 30_000;

/**
 * A test `ssh` on PATH. It records its arguments (NUL-separated) in `argv`, then acts as
 * `body` says. The body can run the remote command as a remote shell would: `sh -c "$cmd"`.
 */
function stubSsh(body: string): {
  env: Record<string, string>;
  argv: () => string[];
  script: string;
} {
  const root = tempDir();
  const bin = join(root, "bin");
  mkdirSync(bin);
  const record = join(root, "argv");
  const stub = join(bin, "ssh");
  writeFileSync(
    stub,
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a"; done > "${record}"\nfor cmd in "$@"; do :; done\n${body}\n`,
  );
  chmodSync(stub, 0o755);
  return {
    script: stub,
    env: childEnv(root, { PATH: withPath(bin) }),
    argv: () => readFileSync(record, "utf8").split("\0").slice(0, -1),
  };
}

/**
 * Ends a hanging stub at any stage, with no help from the transport or the clock. Before its
 * `exec` the stub's command line holds its script path; after it, the marker (its sleep time).
 */
async function endStub(stub: { script: string }, marker: string): Promise<void> {
  await killByMarker([marker, stub.script], CLEANUP_MS);
}

function ssh(env: Record<string, string>, machines: SshDeps["machines"] = () => MACHINES) {
  return sshTransport({ ...realDeps(env), machines, home: "/devd/home" });
}

async function words(t: Transport, machine: string, argv: string[]): Promise<string[]> {
  // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
  const res = await t.exec(machine, ["printf", "%s\\0", ...argv], { timeoutMs: 5000 });
  if (!res.ok) throw new Error(`transport error: ${res.error.kind}`);
  return res.value.stdout.split("\0").slice(0, -1);
}

describe("sshTransport against a stub ssh", () => {
  test(
    "the remote shell gets every word back exactly, and $HOME is not expanded",
    async () => {
      const stub = stubSsh('sh -c "$cmd"');
      const input = ["a b", "it's", "$HOME", "x;y", "*", "line1\nline2", "", "`id`", '"q"'];
      expect(await words(ssh(stub.env), "vm1", input)).toEqual(input);
      const argv = stub.argv();
      expect(argv.slice(0, 18)).toEqual([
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
      ]);
      expect(argv.slice(18, 20)).toEqual(["dev@vm1.tail.net", "--"]);
    },
    BUDGET,
  );

  test(
    "the remote command sees the VM's own $HOME when the caller asks a shell for it",
    async () => {
      const stub = stubSsh('HOME=/vm/home sh -c "$cmd"');
      const res = await ssh(stub.env).exec("vm1", ["sh", "-c", 'echo "$HOME"'], {
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
        timeoutMs: 5000,
      });
      expect(res.ok && res.value.stdout).toBe("/vm/home\n");
    },
    BUDGET,
  );

  const failures: [string, TransportError["kind"]][] = [
    ["Permission denied (publickey).", "key-rejected"],
    ["Permission denied (password).", "key-rejected"],
    ["REMOTE HOST IDENTIFICATION HAS CHANGED", "host-key-changed"],
    ["ssh: connect to host x port 22: Connection timed out", "unreachable"],
    ["Bad owner or permissions on /x/config", "unreachable"],
    ["/x/config: line 3: Bad configuration option", "unreachable"],
  ];
  for (const [text, kind] of failures) {
    for (const first of [false, true]) {
      test(
        `exit 255 with no marker and "${text}"${first ? " after an unrelated line" : ""} is ${kind}`,
        async () => {
          const lead = first ? "echo 'Warning: something else' >&2; " : "";
          const stub = stubSsh(`${lead}echo '${text}' >&2; exit 255`);
          // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
          const res = await ssh(stub.env).exec("vm1", ["true"], { timeoutMs: 5000 });
          expect(!res.ok && res.error.kind).toBe(kind);
        },
        BUDGET,
      );
    }
  }

  test(
    "the remote command's own exit codes are ok results, 255 included, with the marker removed",
    async () => {
      const seven = await ssh(stubSsh('sh -c "$cmd"').env).exec("vm1", ["sh", "-c", "exit 7"], {
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
        timeoutMs: 5000,
      });
      expect(seven.ok && [seven.value.exitCode, seven.value.stderr]).toEqual([7, ""]);
      const own = await ssh(stubSsh('sh -c "$cmd"').env).exec(
        "vm1",
        ["sh", "-c", "echo boom >&2; exit 255"],
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
        { timeoutMs: 5000 },
      );
      expect(own.ok && [own.value.exitCode, own.value.stderr]).toEqual([255, "boom\n"]);
    },
    BUDGET,
  );

  test(
    "a missing ssh binary is spawn-failed",
    async () => {
      const env = childEnv(tempDir(), { PATH: tempDir() });
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      const res = await ssh(env).exec("vm1", ["true"], { timeoutMs: 5000 });
      expect(!res.ok && res.error.kind).toBe("spawn-failed");
    },
    BUDGET,
  );

  test(
    "an unknown alias, an empty argv and timeoutMs 0 start nothing",
    async () => {
      const stub = stubSsh("exit 0");
      const t = ssh(stub.env);
      const kinds = [
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
        await t.exec("nope", ["true"], { timeoutMs: 1000 }),
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
        await t.exec("vm1", [], { timeoutMs: 1000 }),
        await t.exec("vm1", ["true"], { timeoutMs: 0 }),
      ].map((r) => !r.ok && r.error.kind);
      expect(kinds).toEqual(["unknown-machine", "invalid-request", "invalid-request"]);
      expect(() => stub.argv()).toThrow();
    },
    BUDGET,
  );

  test(
    "stdin reaches the remote program",
    async () => {
      const res = await ssh(stubSsh('sh -c "$cmd"').env).exec("vm1", ["cat"], {
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
        timeoutMs: 5000,
        stdin: "hello\nthere",
      });
      expect(res.ok && res.value.stdout).toBe("hello\nthere");
    },
    BUDGET,
  );

  // The ssh stub marks that it runs, then hangs. The test waits for that mark, then moves the
  // fake clock past the limit: the transport must kill the stub's group and report timeout.
  // Nothing here waits on real time for the result: the waits below only bound a failure.
  test(
    "a stub that hangs returns timeout when the clock passes the limit, and the stub is ended",
    async () => {
      const root = tempDir();
      const started = join(root, "started");
      // The mark appears whole: the stub writes it aside and moves it into place.
      // The stub's command line holds this marker (its sleep time), so the test can find and
      // end it with no help from the transport or the clock.
      const marker = `sleep 600.${BigInt(`0x${randomUUID().replaceAll("-", "")}`)}`;
      const stub = stubSsh(
        // hygiene-allow real-deadline: the stub hangs until the transport kills it.
        `echo $$ > "${started}.new"\nmv "${started}.new" "${started}"\nexec ${marker}`,
      );
      const clock = new FakeClock(1_000);
      const t = sshTransport({
        ...realDeps(stub.env),
        clock,
        machines: () => MACHINES,
        home: "/devd/home",
      });
      // hygiene-allow real-deadline: a limit on the fake clock, which only the test moves.
      const pending = t.exec("vm1", ["true"], { timeoutMs: 20_000 });
      let pid = 0;
      let ended = false;
      void pending.finally(() => {
        ended = true;
      });
      try {
        await waitForFile(started, READY_MS);
        pid = Number(readFileSync(started, "utf8"));
        expect(pid).toBeGreaterThan(1);
        clock.advance(19_999);
        await turn();
        // One millisecond short of the limit: the stub still runs.
        expect(() => process.kill(pid, 0)).not.toThrow();
        clock.advance(1);
        const res = await withDeadline("the transport's answer", pending, ANSWER_MS);
        // hygiene-allow real-deadline: an expected value, not a wait.
        expect(!res.ok && res.error).toEqual({ kind: "timeout", timeoutMs: 20_000 });
        // The result came after the child was reaped, so the stub is gone.
        expect(() => process.kill(pid, 0)).toThrow();
      } finally {
        if (!ended) {
          // End the stub by its command line: this holds when the readiness mark never
          // came and the pid is not known, and does not use the clock or the transport.
          await endStub(stub, marker);
          // A stub that had not started yet is ended by the transport's own limit.
          if (!ended) clock.advance(20_000);
        }
        await withDeadline("the transport's cleanup", pending, CLEANUP_MS).catch(async (err) => {
          await endStub(stub, marker);
          throw err;
        });
      }
    },
    HANG_BUDGET,
  );

  // The cleanup that ends a hung stub must find it at any stage. The stub holds on a fifo
  // before its `exec` (a readiness barrier) or has already run `exec`; the test runs the
  // cleanup in that state, and the transport must then reap the stub. No clock is moved.
  for (const beforeExec of [true, false]) {
    test(
      `the stub cleanup ends a hung stub ${beforeExec ? "before" : "after"} its exec, and it is reaped`,
      async () => {
        const root = tempDir();
        const started = join(root, "started");
        const hold = join(root, "hold");
        const marker = `sleep 600.${BigInt(`0x${randomUUID().replaceAll("-", "")}`)}`;
        // Before the exec the stub blocks opening a fifo that nothing writes to.
        const barrier = beforeExec ? `mkfifo "${hold}"\n` : "";
        const wait = beforeExec ? `read _ < "${hold}"\n` : "";
        const stub = stubSsh(
          // hygiene-allow real-deadline: the stub hangs until the cleanup ends it.
          `${barrier}echo $$ > "${started}.new"\nmv "${started}.new" "${started}"\n${wait}exec ${marker}`,
        );
        const clock = new FakeClock(1_000);
        const t = sshTransport({
          ...realDeps(stub.env),
          clock,
          machines: () => MACHINES,
          home: "/devd/home",
        });
        // hygiene-allow real-deadline: a limit on the fake clock, which no one moves here.
        const pending = t.exec("vm1", ["true"], { timeoutMs: 20_000 });
        let ended = false;
        void pending.finally(() => {
          ended = true;
        });
        try {
          await waitForFile(started, READY_MS);
          const pid = Number(readFileSync(started, "utf8"));
          expect(pid).toBeGreaterThan(1);
          if (!beforeExec) expect(await awaitMarker(marker, EXEC_MS)).toBe(true);
          // The stub is in the state under test: its command line holds the script path
          // before the exec, and the marker after it.
          expect(ended).toBe(false);
          expect(() => process.kill(pid, 0)).not.toThrow();
          await endStub(stub, marker);
          await withDeadline("the transport's answer", pending, ANSWER_MS);
          // The transport reaped the child before it answered, so the pid is gone.
          expect(() => process.kill(pid, 0)).toThrow();
        } finally {
          if (!ended) {
            await endStub(stub, marker);
            clock.advance(20_000);
          }
          await withDeadline("the transport's cleanup", pending, CLEANUP_MS);
        }
      },
      HANG_BUDGET,
    );
  }

  test(
    "a machine added to the list between two calls is used by the second",
    async () => {
      const stub = stubSsh('sh -c "$cmd"');
      let list: SshDeps["machines"] extends () => infer R ? R : never = {};
      const t = ssh(stub.env, () => list);
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      const first = await t.exec("vm1", ["true"], { timeoutMs: 5000 });
      expect(!first.ok && first.error.kind).toBe("unknown-machine");
      list = MACHINES;
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      const second = await t.exec("vm1", ["true"], { timeoutMs: 5000 });
      expect(second.ok && second.value.exitCode).toBe(0);
    },
    BUDGET,
  );
});

describe("machineTransport and localTransport", () => {
  const local = (env: Record<string, string>): Transport => localTransport(realDeps(env));

  test(
    "hq runs the argv locally and never starts ssh",
    async () => {
      const stub = stubSsh("exit 99");
      const t = machineTransport({
        ...realDeps(stub.env),
        machines: () => MACHINES,
        home: "/devd/home",
      });
      expect(await words(t, "hq", ["a b", "$HOME"])).toEqual(["a b", "$HOME"]);
      expect(() => stub.argv()).toThrow();
    },
    BUDGET,
  );

  test(
    "stdin reaches the local program, and a non-zero exit is an ok result",
    async () => {
      const t = local(childEnv(tempDir()));
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      const cat = await t.exec("hq", ["cat"], { timeoutMs: 5000, stdin: "abc" });
      expect(cat.ok && cat.value.stdout).toBe("abc");
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      const bad = await t.exec("hq", ["sh", "-c", "exit 255"], { timeoutMs: 5000 });
      expect(bad.ok && bad.value.exitCode).toBe(255);
    },
    BUDGET,
  );
});
