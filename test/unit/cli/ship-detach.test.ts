import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { shipCommand } from "../../../src/cli/ship.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { FileTracker } from "../../../src/trackers/file.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SESSION = "00000000-0000-4000-8000-000000000001";

function setup(env: Record<string, string>) {
  const home = tempDir("ship-detach-");
  const tracker = join(home, "tracker.json");
  writeFileSync(
    tracker,
    JSON.stringify({
      states: [{ id: "s1", name: "In Progress", type: "started" }],
      projects: [{ id: "pp", name: "p" }],
      cards: [{ id: "A-1", title: "t", state: "In Progress", project: "p", description: "d" }],
    }),
  );
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      connections: {
        c: {
          kind: "file",
          file: tracker,
          states: {
            ready: "In Progress",
            in_progress: "In Progress",
            in_review: "In Progress",
            done: "In Progress",
          },
        },
      },
      projects: { p: { repo: "/r/o/p", connection: "c", teams: ["A"] } },
    }),
  );
  // The log of the run is `<card>-<now>.log`; its status lets the follow end at once.
  const dir = join(home, "tmp", "verify-log");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "A-1-1000.log.status"), "7\n");
  const opened = Store.openIn(home, undefined, new FakeClock(1_000));
  if (!opened.ok) throw new Error("cannot open the store");
  opened.value.insertSession({
    session_id: SESSION,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: SESSION,
    cwd: "/w",
    status: "running",
    started_at: 1,
    secret_hash: hashSessionSecret("sec"),
  });
  opened.value.close();
  const calls: RunRequest[] = [];
  const output: string[] = [];
  const never = (what: string) => () => {
    throw new Error(`the test never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: {
      DEVD_HOME: home,
      PATH: "/bin",
      DEVD_SESSION_SECRET: "sec",
      DEVD_ROLE: "engineer",
      DEVD_CARD: "A-1",
      DEVD_PROJECT: "p",
      ...env,
    },
    cwd: tempDir("ship-detach-cwd-"),
    platform: "linux",
    out: (line: string) => output.push(line),
    err: (line: string) => output.push(line),
    which: (command: string) => `/bin/${command}`,
    tracker: () => new FileTracker(tracker, new FakeClock(1_000)),
    reviewer: never("a reviewer"),
    verifyResults: never("verify results"),
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    verifyCard: async () => ({ result: null, error: null }),
    exec: async (req: RunRequest) => {
      calls.push(req);
      return ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 0,
      });
    },
  };
  return { deps, calls, output };
}

test("a ship in a session runs in its own unit without the session id", async () => {
  const w = setup({ DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" });
  const code = await shipCommand(["A-1", "--follow"], w.deps);
  expect(code).toBe(7);
  expect(w.calls).toHaveLength(1);
  const args = w.calls[0]?.args ?? [];
  expect(w.calls[0]?.cmd).toBe("systemd-run");
  expect(args).toContain("--user");
  expect(args.some((a) => /^devd-ship-A-1-\d+$/.test(a))).toBe(true);
  expect(args).toContain(`DEVD_HANDOFF_SESSION_ID=${SESSION}`);
  expect(args.some((a) => a === "DEVD_SESSION_ID" || a.startsWith("DEVD_SESSION_ID="))).toBe(false);
  expect(args.slice(-3)).toEqual(["ship", "A-1", "--follow"]);
});

test("a detached run does not detach again", async () => {
  const w = setup({ DEVD_HANDOFF_SESSION_ID: SESSION, DEVD_VERIFY_DETACHED: "1" });
  const code = await shipCommand(["A-1"], w.deps);
  expect(w.calls.filter((c) => c.cmd === "systemd-run")).toHaveLength(0);
  // The run reached the ship of the card: it refused at its first git step, outside a repository.
  expect(code).toBe(1);
  expect(w.output.join("")).toContain("refused git-failed");
});

test("a rerun of CI does not detach", async () => {
  const w = setup({ DEVD_SESSION_ID: SESSION });
  await shipCommand(["A-1", "--rerun-ci", "--cause", "flaky"], w.deps).catch(() => 1);
  expect(w.calls.filter((c) => c.cmd === "systemd-run")).toHaveLength(0);
});
