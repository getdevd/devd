import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const done = (stdout: string): RunOutput => ({
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout,
  stderr: "",
  truncated: false,
  durationMs: 1,
});

test("a full tick reads a plain ssh worker over ssh and calls no tailscale or gcloud", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: {
        hq: { slots: 4 },
        box: { slots: 2, ssh: { host: "box.net", user: "dev", key: "/k" } },
      },
    }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const store = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!store.ok) throw new Error("store");
  insertOpen(store.value, {
    session_id: "s1",
    name: "eng:s1",
    role: "engineer",
    card_id: "C1",
    project: "p",
    runtime: "fake",
    handle: "h",
    machine: "box",
    cwd: "/",
    status: "running",
    started_at: 1,
  });
  store.value.close();

  const cloud: string[] = [];
  const ssh: string[] = [];
  const transport: Transport = {
    async exec(machine, argv) {
      ssh.push(`${machine}:${argv[2] ?? ""}`);
      return ok(
        done(
          JSON.stringify({ result: "running", session_id: "s1", name: "n", handle: "h", cwd: "/" }),
        ),
      );
    },
  };
  const never = (what: string) => (): never => {
    throw new Error(`no ${what}`);
  };
  const reply = { exitCode: 0, stdout: "", stderr: "" };
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: home,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: never("code host"),
    readStdin: async () => "",
    transport,
    exec: async (req: RunRequest) => {
      cloud.push(req.cmd);
      return ok(done(""));
    },
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        raiseCap: async () => reply,
        spawn: async () => reply,
        worker: { live: never("worker"), stopUnit: never("worker") },
        tell: async () => reply,
      },
    },
  };
  expect(await main(["tick"], deps)).toBe(0);
  expect(cloud.filter((c) => c === "tailscale" || c === "gcloud")).toEqual([]);
  // The stall check reads each running pane of the worker over ssh.
  expect(ssh).toContain("box:pane");
  expect(ssh.every((c) => c.startsWith("box:"))).toBe(true);
});
