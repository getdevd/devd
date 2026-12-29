import { statfsSync, statSync } from "node:fs";
import { availableParallelism, totalmem, userInfo } from "node:os";
import { join } from "node:path";
import { describeRunError, run } from "../core/run.ts";
import { claudeInstalled, claudeLoggedIn } from "../sessions/claude/auth.ts";
import { sandboxHostCheck } from "../sessions/claude/sandbox.ts";
import type { MachineProbe, VersionProbe } from "../sessions/machine.ts";

const LOGINCTL_MS = 10_000;

const VERSION_MS = 10_000;

const SANDBOX_MS = 10_000;

/** Runs `<program> --version` found on env's PATH, with env as its whole environment. */
async function versionOf(
  program: string,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string | undefined,
  deps: Parameters<typeof run>[1],
): Promise<VersionProbe> {
  const found = Bun.which(program, { PATH: env.PATH ?? "" });
  if (found === null) return { exitCode: null, output: `${program} is not on the session PATH` };
  const res = await run(
    {
      cmd: found,
      args: ["--version"],
      purpose: `preflight: ${program} --version`,
      timeoutMs: VERSION_MS,
      env: Object.fromEntries(
        Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined),
      ),
      ...(cwd === undefined ? {} : { cwd }),
    },
    deps,
  );
  if (!res.ok) return { exitCode: null, output: describeRunError(res.error) };
  if (res.value.timedOut) return { exitCode: null, output: `${program} --version timed out` };
  const stdout = res.value.stdout.trim();
  const output = res.value.exitCode === 0 ? stdout : `${stdout}\n${res.value.stderr.trim()}`.trim();
  return { exitCode: res.value.exitCode, output };
}

export const realProbe: MachineProbe = {
  platform: process.platform,
  user: userInfo().username,
  cores: availableParallelism(),
  memory_gib: totalmem() / 2 ** 30,
  claudeInstalled,
  claudeLoggedIn,
  credentialsSize: (home) =>
    statSync(join(home, ".claude", ".credentials.json"), { throwIfNoEntry: false })?.size ?? null,
  freeDiskBytes: (path) => {
    try {
      const fs = statfsSync(path);
      return fs.bavail * fs.bsize;
    } catch {
      return null;
    }
  },
  toolVersion: (tool, env, deps) => versionOf(tool, env, undefined, deps),
  bunVersion: (env, deps) => versionOf("bun", env, undefined, deps),
  devdVersion: (env, deps) => versionOf("devd", env, env.HOME, deps),
  sandboxHost: async (env, deps) => {
    const path = env.PATH ?? "";
    const whole = Object.fromEntries(
      Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined),
    );
    return sandboxHostCheck({
      os: process.platform === "darwin" ? "darwin" : "linux",
      has: (program) => Bun.which(program, { PATH: path }) !== null,
      run: async (argv) => {
        const [program = "", ...args] = argv;
        const found = Bun.which(program, { PATH: path });
        if (found === null) return null;
        const res = await run(
          {
            cmd: found,
            args,
            purpose: "sandbox host check",
            timeoutMs: SANDBOX_MS,
            env: whole,
          },
          deps,
        );
        return res.ok && !res.value.timedOut ? res.value.exitCode : null;
      },
    });
  },
  linger: async (user, deps) => {
    const res = await run(
      {
        cmd: "loginctl",
        args: ["show-user", user, "--property=Linger"],
        purpose: "doctor: loginctl show-user",
        timeoutMs: LOGINCTL_MS,
      },
      deps,
    );
    return res.ok && !res.value.timedOut && res.value.exitCode === 0 ? res.value.stdout : null;
  },
};
