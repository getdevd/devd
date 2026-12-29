import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { run } from "../../../src/core/run.ts";
import { syncMachine } from "../../../src/machines/sync.ts";
import { sshTransport, type Transport } from "../../../src/remote/transport.ts";
import { childEnv } from "../../helpers/env.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The one stub install a test runs may take this long: the worst case of a test is this plus setup. */
const INSTALL_MS = 3_000;
const V = "9.9.9";
const PLUGIN = "devd-next@devd-next";

function reply(stdout: string) {
  return ok({
    exitCode: 0,
    stdout,
    stderr: "",
    pid: 1,
    signal: null,
    timedOut: false,
    truncated: false,
    durationMs: 0,
  });
}

/**
 * Runs the install through the real ssh transport. Its process runner is swapped for `sh -c` on
 * the remote command string the transport builds, so the quoting is the one ssh would get.
 * The stub install.sh is stdin, and the environment has no DEVD_RELEASE_REPO.
 */
function rig(dir: string, o: { binary: string; plugin: string }) {
  const calls: string[][] = [];
  const out = join(dir, "seen");
  const stub = `printf %s "$DEVD_RELEASE_REPO" > '${out}'\n`;
  const clock = realClock;
  const logger = new MemoryLogger(clock);
  const ssh = sshTransport({
    clock,
    logger,
    home: dir,
    machines: () => ({ w1: { ssh: { host: "h", user: "u", key: "/k" } } }),
    exec: (req, deps) => {
      const remote = req.args?.[req.args.length - 1] ?? "";
      return run(
        {
          cmd: "sh",
          args: ["-c", remote],
          stdin: req.stdin ?? stub,
          env: childEnv(dir),
          cwd: dir,
          purpose: "test: stub install",
          timeoutMs: INSTALL_MS,
        },
        deps,
      );
    },
  });
  const transport: Transport = {
    async exec(m, argv, opts) {
      calls.push([...argv]);
      if (argv[0] === "devd") return reply(`${o.binary}\n`);
      if (argv[0] === "claude") return reply(`  ❯ ${PLUGIN}\n    Version: ${o.plugin}\n`);
      return ssh.exec(m, argv, { ...opts, stdin: stub });
    },
  };
  const sync = (releaseRepo: string | undefined) =>
    syncMachine("w1", V, {
      transport,
      store: { getMachinePower: () => null, liveSessions: () => [] },
      pluginId: PLUGIN,
      releaseRepo,
    });
  const installs = () => calls.filter((c) => c.includes("bash")).length;
  return { run: sync, installs, seen: () => (existsSync(out) ? readFileSync(out, "utf8") : null) };
}

function withDir(fn: (dir: string) => Promise<void>) {
  return () => fn(tempDir("sync-repo-"));
}

describe("syncMachine passes the release repo to install.sh", () => {
  test(
    "an older plugin installs with the configured repo in the script's environment",
    withDir(async (dir) => {
      const r = rig(dir, { binary: V, plugin: "9.9.8" });
      await r.run("owner/name");
      expect(r.seen()).toBe("owner/name");
    }),
  );

  test(
    "a value with quotes and a semicolon arrives unchanged and runs nothing",
    withDir(async (dir) => {
      const marker = join(dir, "marker");
      const value = `a b'; touch ${marker}; '`;
      const r = rig(dir, { binary: V, plugin: "9.9.8" });
      await r.run(value);
      expect(r.seen()).toBe(value);
      expect(existsSync(marker)).toBe(false);
    }),
  );

  test(
    "an install with no release repo fails by name and runs no install.sh",
    withDir(async (dir) => {
      const r = rig(dir, { binary: V, plugin: "9.9.8" });
      for (const none of [undefined, ""]) {
        expect(await r.run(none)).toMatch(/^failed: .*release repo/);
      }
      expect(r.installs()).toBe(0);
    }),
  );

  test(
    "a current binary and plugin succeed with no release repo and no install",
    withDir(async (dir) => {
      const r = rig(dir, { binary: V, plugin: V });
      expect(await r.run(undefined)).toBe(`ok ${V}`);
      expect(r.installs()).toBe(0);
    }),
  );
});
