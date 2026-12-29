import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { run } from "../../../src/core/run.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { sandboxSettings } from "../../../src/sessions/sandbox-policy.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import type { VerifyDeps, VerifyOutcome } from "../../../src/verify/verify.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

/** A dummy `srt` file, so the program is found on PATH; the fake runner never starts it. */
function dummySrt(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "srt"), "#!/bin/sh\n");
  chmodSync(join(dir, "srt"), 0o755);
}

/** The result of an `echo <word>` command: the word. */
function echoed(args: readonly string[]) {
  return ok({
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: `${args.at(-1)?.replace("echo ", "")}\n`,
    stderr: "",
    truncated: false,
    durationMs: 0,
  });
}

type Rig = { calls: string[]; code: number; err: string; ran: string[]; codexLooks: boolean };

/** One verify with a fake verifier that hands a lint and a test command to `execRepo`. */
async function verifyWith(opts: {
  platform: string;
  config: Record<string, unknown>;
  withSrt: boolean;
  full?: boolean;
  env?: Record<string, string>;
}): Promise<Rig & { home: string; cwd: string }> {
  const home = tempDir("verify-srt-");
  const bin = join(home, "bin");
  const calls: string[] = [];
  if (opts.withSrt) dummySrt(bin);
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(opts.config));
  const cwd = markCheckout(home);
  const ran: string[] = [];
  let err = "";
  let codexLooks = false;
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, ...(opts.env ?? {}) },
    cwd,
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: (name: string) => {
      if (name === "codex") codexLooks = true;
      return null;
    },
    platform: opts.platform,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    // The fake runner: it logs each `srt` call with its settings file and temp folder.
    exec: async (req) => {
      calls.push(
        [
          (req.args ?? []).join(" "),
          req.env?.CLAUDE_CODE_TMPDIR ?? "",
          readFileSync(req.args?.[1] ?? "", "utf8"),
        ].join("|"),
      );
      return echoed(req.args ?? []);
    },
    verifyCard: async (_input, vd: VerifyDeps): Promise<VerifyOutcome> => {
      // With no sandbox runner the verifier runs the bare command: a stand-in answers it.
      const bare: typeof run = async (req) => echoed(req.args ?? []);
      const exec = vd.execRepo ?? bare;
      for (const word of ["lint", "test"]) {
        const res = await exec(
          {
            cmd: "sh",
            args: ["-c", `echo ${word}`],
            cwd,
            env: vd.env,
            // hygiene-allow real-deadline: the kill limit of an `echo` that ends at once.
            timeoutMs: 10_000,
            purpose: "test: a repo command",
          },
          { clock: vd.clock, logger: new MemoryLogger(vd.clock) },
        );
        ran.push(res.ok ? res.value.stdout.trim() : JSON.stringify(res.error));
      }
      return { result: null, error: null };
    },
  };
  const argv = ["verify", "--card", "A-1", ...(opts.full === true ? ["--full"] : [])];
  const code = await main(argv, deps);
  return { calls, code, err, ran, codexLooks, home, cwd };
}

const Settings = z.object({
  filesystem: z.object({ allowWrite: z.array(z.string()) }),
  network: z.unknown(),
});
const Hosts = z.object({
  sandbox: z.object({ network: z.object({ allowedDomains: z.array(z.string()) }) }),
});
const Session = z.object({
  sandbox: z.object({ filesystem: z.object({ allowWrite: z.array(z.string()) }) }),
});

const standalone = (extra: Record<string, unknown> = {}) => ({
  projects: { p1: { repo: "/r/p1", engineer_writable: ["/data/x"] } },
  ...extra,
});

for (const full of [false, true]) {
  test(`${full ? "a full" : "a static"} verify on darwin runs every command through srt`, async () => {
    const r = await verifyWith({
      platform: "darwin",
      config: standalone(),
      withSrt: true,
      full,
      env: { DEVD_PROJECT: "p1" },
    });
    expect(r.code).toBe(0);
    expect(r.ran).toEqual(["lint", "test"]);
    expect(r.calls).toHaveLength(2);
    expect(r.codexLooks).toBe(false);
    for (const call of r.calls) {
      const [args = "", tmp = "", settingsText = ""] = call.split("|");
      expect(args).toStartWith("--settings ");
      const s = Settings.parse(JSON.parse(settingsText));
      expect(s.filesystem.allowWrite).toEqual([
        r.cwd,
        tmp,
        "/data/x",
        join(r.home, ".bun", "install", "cache"),
        join(r.home, ".npm"),
        join(r.home, ".cache"),
        join(r.home, "Library", "Caches"),
      ]);
      const hosts = Hosts.parse(sandboxSettings({ worktree: "w", gitFolder: "g" })).sandbox.network
        .allowedDomains;
      expect(hosts).toContain("registry.npmjs.org");
      expect(s.network).toEqual({
        strictAllowlist: true,
        allowedDomains: hosts,
        deniedDomains: [],
      });
      expect(tmp).not.toBe("");
    }
  });
}

test("darwin with no srt stops, names srt and runs no repo command", async () => {
  const r = await verifyWith({ platform: "darwin", config: standalone(), withSrt: false });
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("srt");
  expect(r.ran).toEqual([]);
});

test("linux, and darwin with an hq block, run the bare commands", async () => {
  const linux = await verifyWith({ platform: "linux", config: standalone(), withSrt: true });
  expect(linux.code).toBe(0);
  expect(linux.ran).toEqual(["lint", "test"]);
  expect(linux.calls).toEqual([]);
  const fleet = await verifyWith({
    platform: "darwin",
    config: standalone({ hq: { host: "hq.example", user: "u", key: "/k/id" } }),
    withSrt: true,
  });
  expect(fleet.code).toBe(0);
  expect(fleet.ran).toEqual(["lint", "test"]);
  expect(fleet.calls).toEqual([]);
});

test("the settings of an Engineer session do not change", () => {
  const s = Session.parse(
    sandboxSettings({
      worktree: "/w",
      gitFolder: "/g",
      extraWritable: ["/data/x"],
      home: "/h",
    }),
  );
  expect(s.sandbox.filesystem.allowWrite).toEqual([
    "/w",
    "/data/x",
    "/g",
    // hygiene-allow temp-dir: the fixed temp folder of the Claude sandbox, as the policy names it.
    "/tmp/claude",
    "/h/.bun/install/cache",
    "/h/.npm",
    "/h/.cache",
    "/h/Library/Caches",
  ]);
});
