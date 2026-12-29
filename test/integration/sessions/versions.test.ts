import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { realProbe } from "../../../src/cli/probe.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { exec } from "../../helpers/cli.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { childEnv } from "../../helpers/env.ts";
import { fakeProbe, whichAll } from "../../helpers/preflight.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const Failure = z.object({ check: z.string(), detail: z.string(), fix: z.string() });

const GIT_DEADLINE_MS = 60_000;
const budget = 12 * GIT_DEADLINE_MS + 30_000;

/** A program that runs `body` (a shell command) whatever its arguments. */
function stub(dir: string, name: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/**
 * Runs the preflight with the real version probes. The session gets `home`/.local/bin
 * first, so a program there wins in a session; the `other` directory is on the caller's
 * PATH only after it. The check runs from a subdirectory with its own `.bun-version`.
 */
async function run(setup: { bun: string; devd: string; rootPin?: string | null }) {
  const t = await engineerRepo();
  const home = tempDir();
  const other = tempDir();
  if (setup.rootPin !== null)
    writeFileSync(join(t.repo.dir, ".bun-version"), `${setup.rootPin ?? "1.4.3"}\n`);
  const sub = join(t.repo.dir, "sub");
  mkdirSync(sub);
  writeFileSync(join(sub, ".bun-version"), "0.0.1\n");
  stub(join(home, ".local", "bin"), "bun", setup.bun);
  stub(join(home, ".local", "bin"), "devd", setup.devd);
  // What the caller's own PATH would give: the opposite answers.
  stub(other, "bun", "echo 0.0.1");
  stub(other, "devd", "echo 0.0.1");
  const callers: Record<string, string> = t.env;
  const env = { ...callers, HOME: home, PATH: `${other}:${callers.PATH ?? ""}` };
  // The preflight runs in a child started in `sub`, so a check that reads the working
  // directory sees the opposing .bun-version.
  const res = await exec({
    cmd: process.execPath,
    args: [join(import.meta.dir, "versions.worker.ts"), t.repo.dir, JSON.stringify(env)],
    purpose: "test: preflight from a directory with another .bun-version",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 60_000,
    cwd: sub,
    env: childEnv(t.repo.home),
  });
  expect(res.exitCode).toBe(0);
  return z.array(Failure).parse(JSON.parse(res.stdout));
}

const VERSION = "9.9.9";

describe("the bun version check", () => {
  test(
    "a bun that differs from .bun-version fails with both versions; an equal one passes",
    async () => {
      const bad = await run({ bun: "echo 1.4.2", devd: `echo ${VERSION}` });
      expect(bad.map((f) => f.check)).toEqual(["bun-version"]);
      expect(bad[0]?.detail).toContain("1.4.2");
      expect(bad[0]?.detail).toContain("1.4.3");
      expect(bad[0]?.fix).toContain("1.4.3");
      expect(await run({ bun: "echo 1.4.3", devd: `echo ${VERSION}` })).toEqual([]);
    },
    2 * budget,
  );

  test(
    "a repo with no .bun-version has no bun check",
    async () => {
      const res = await run({ bun: "echo 9.9.9", devd: `echo ${VERSION}`, rootPin: null });
      expect(res).toEqual([]);
    },
    budget,
  );
});

describe("the devd binary check", () => {
  test(
    "a devd on the session PATH with another version fails; the same version passes",
    async () => {
      const bad = await run({ bun: "echo 1.4.3", devd: "echo 0.0.9" });
      expect(bad.map((f) => f.check)).toEqual(["devd-binary"]);
      expect(bad[0]?.detail).toContain("0.0.9");
      expect(bad[0]?.detail).toContain(VERSION);
      expect(bad[0]?.fix).toBe(`scripts/install.sh ${VERSION}`);
      expect(await run({ bun: "echo 1.4.3", devd: `echo ${VERSION}` })).toEqual([]);
    },
    2 * budget,
  );

  test(
    "a devd that prints the running version but exits 2 with the schema error fails and shows the probe output",
    async () => {
      const msg = "devd: the database schema is version 14, newer than this devd supports (13)";
      const bad = await run({
        bun: "echo 1.4.3",
        devd: `echo ${VERSION}; echo '${msg}' >&2; exit 2`,
      });
      expect(bad.map((f) => f.check)).toEqual(["devd-binary"]);
      expect(bad[0]?.detail).toContain(msg);
    },
    budget,
  );
});

describe("the devd binary check with an injected probe", () => {
  test("a nonzero exit fails even when the output is the running version", async () => {
    // Imported here so a tree without the module fails this test by assertion.
    const mod = await import("../../../src/sessions/versions.ts").catch(() => undefined);
    expect(mod).toBeDefined();
    const devdBinaryFailures = mod?.devdBinaryFailures;
    if (devdBinaryFailures === undefined) return;
    const clock = new FakeClock();
    const deps = {
      clock,
      logger: new MemoryLogger(clock),
      env: { HOME: "/home/x", PATH: "/bin" },
      which: whichAll,
      version: "9.9.9",
    };
    const probe = (exitCode: number) =>
      fakeProbe({ devdVersion: async () => ({ exitCode, output: "9.9.9" }) });
    const bad = await devdBinaryFailures({ ...deps, probe: probe(2) });
    expect(bad.map((f) => f.check)).toEqual(["devd-binary"]);
    expect(await devdBinaryFailures({ ...deps, probe: probe(0) })).toEqual([]);
  });
});

describe("the bun check in a linked worktree", () => {
  test(
    "the pin of the worktree that the repo names decides, not the primary checkout's",
    async () => {
      const t = await engineerRepo();
      writeFileSync(join(t.repo.dir, ".bun-version"), "1.4.3\n");
      const linked = join(tempDir(), "linked");
      await t.repo.git(["worktree", "add", "-q", "--detach", linked]);
      writeFileSync(join(linked, ".bun-version"), "1.4.2\n");
      const mod = await import("../../../src/sessions/preflight.ts");
      expect(typeof mod.bunFailures).toBe("function");
      const deps = {
        clock: t.clock,
        logger: new MemoryLogger(t.clock),
        env: t.env,
        which: whichAll,
        probe: fakeProbe({ bunVersion: async () => ({ exitCode: 0, output: "1.4.2" }) }),
      };
      expect(await mod.bunFailures(linked, deps)).toEqual([]);
      const bad = await mod.bunFailures(t.repo.dir, deps);
      expect(bad.map((f) => f.check)).toEqual(["bun-version"]);
    },
    budget,
  );
});

describe("the version checks on darwin", () => {
  async function darwinDeps(over: Parameters<typeof fakeProbe>[0]) {
    // Supervised, so the real probe's 10 s process deadline fires if its child hangs.
    const clock = new SupervisedClock(0);
    const home = tempDir();
    stub(join(home, ".local", "bin"), "devd", "echo 9.9.9");
    return {
      clock,
      logger: new MemoryLogger(clock),
      env: { HOME: home, PATH: "/usr/bin:/bin", ANTHROPIC_API_KEY: "sk-x" },
      which: whichAll,
      version: "9.9.9",
      probe: fakeProbe({ platform: "darwin", ...over }),
    };
  }

  test("darwin devd-binary probes devd --version with sessionBaseEnv and fails on another version", async () => {
    // Imported here so a tree without the module fails this test by assertion.
    const mod = await import("../../../src/sessions/versions.ts").catch(() => undefined);
    expect(mod?.devdBinaryFailures).toBeDefined();
    if (mod === undefined) return;
    const seen: Array<Record<string, string | undefined>> = [];
    const probe = (output: string) => async (env: Record<string, string | undefined>) => {
      seen.push(env);
      return { exitCode: 0, output };
    };
    const bad = await mod.devdBinaryFailures(await darwinDeps({ devdVersion: probe("0.0.9") }));
    expect(bad.map((f) => f.check)).toEqual(["devd-binary"]);
    expect(bad[0]?.detail).toContain("0.0.9");
    const deps = await darwinDeps({ devdVersion: probe("9.9.9") });
    expect(await mod.devdBinaryFailures(deps)).toEqual([]);
    expect(seen).toHaveLength(2);
    const last = seen[1];
    const home = deps.env.HOME;
    expect(last?.HOME).toBe(home);
    expect(last?.PATH).toBe(`${home}/.local/bin:/usr/bin:/bin`);
    expect(last?.DISABLE_AUTOUPDATER).toBe("1");
    expect(last?.ANTHROPIC_API_KEY).toBeUndefined();
    // The real probe runs `devd --version` through that PATH: the stand-in answers only to it.
    stub(join(home, ".local", "bin"), "devd", '[ "$1" = "--version" ] && echo 0.0.9 || exit 1');
    const real = await mod.devdBinaryFailures({
      ...deps,
      probe: fakeProbe({ platform: "darwin", devdVersion: realProbe.devdVersion }),
    });
    expect(real.map((f) => f.check)).toEqual(["devd-binary"]);
    expect(real[0]?.detail).toContain("is 0.0.9");
  }, 12_000);

  test("darwin bun-version fails when the session bun differs from .bun-version", async () => {
    const mod = await import("../../../src/sessions/versions.ts").catch(() => undefined);
    expect(mod?.bunVersionFailures).toBeDefined();
    if (mod === undefined) return;
    const root = tempDir();
    writeFileSync(join(root, ".bun-version"), "1.4.3\n");
    const bad = await mod.bunVersionFailures(
      root,
      await darwinDeps({ bunVersion: async () => ({ exitCode: 0, output: "1.4.2" }) }),
    );
    expect(bad.map((f) => f.check)).toEqual(["bun-version"]);
    const same = await mod.bunVersionFailures(
      root,
      await darwinDeps({ bunVersion: async () => ({ exitCode: 0, output: "1.4.3" }) }),
    );
    expect(same).toEqual([]);
  });
});
