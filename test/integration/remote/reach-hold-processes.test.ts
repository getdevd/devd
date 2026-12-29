/**
 * The reach hold across real processes: a hold that one devd process records holds the next
 * process, and a probe whose record cannot be written still ends the hold in its own process.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import { machineTransport } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { exec } from "../../helpers/cli.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WORKER = join(import.meta.dir, "reach-hold.worker.ts");
const NOW = 1_800_000_000_000;
// hygiene-allow real-deadline: the fakes answer at once; nothing waits on this limit.
const PROBE_MS = 10_000;
const MARK = "devd-remote-started\n";
const ID = "11111111-1111-4111-8111-111111111111";
const REQUEST: StartRequest = {
  attempt: ID,
  card: StartRequest.shape.card.parse("MOX-9"),
  project: "p1",
  repo_path: "/r/a",
  brief: "Card MOX-9",
  card_text: { connection: "one", title: "T", description: "D" },
};
const LIVE = { result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 };
const STARTED = {
  result: "started",
  session_id: ID,
  name: "eng:MOX-9",
  handle: "h1",
  cwd: "/r/a/.devd/worktrees/MOX-9",
  branch: "devd/MOX-9",
  secret_hash: "a".repeat(64),
};

function out(exitCode: number, stdout: string, stderr: string): RunOutput {
  return {
    pid: 1,
    exitCode,
    signal: null,
    timedOut: false,
    stdout,
    stderr,
    truncated: false,
    durationMs: 1,
  };
}

/** A new transport and client on `home` whose ssh answers with `answer`; it counts its calls. */
function proc(home: string, clock: FakeClock, calls: RunRequest[], answer: () => RunOutput) {
  const transport = machineTransport({
    machines: () => ({ a: { ssh: { host: "a.tail.net", user: "dev", key: "/k" } } }),
    home,
    clock,
    logger: new MemoryLogger(clock),
    exec: async (req: RunRequest) => {
      calls.push(req);
      return ok(answer());
    },
  });
  return { transport, client: workerClient(transport) };
}

/** Makes one failed `live` call to worker `a` in a separate bun process, on `home`. */
async function failInChild(home: string): Promise<void> {
  const child = await exec({
    cmd: process.execPath,
    args: [WORKER, home, String(NOW)],
    purpose: "test: reach hold child",
    // hygiene-allow real-deadline: a backstop for a child that ends at once.
    timeoutMs: 60_000,
  });
  expect(child.exitCode).toBe(0);
}

const skipped = (res: { ok: boolean; error?: { kind: string; detail: string } }) =>
  !res.ok && res.error?.kind === "not-run" && res.error.detail.startsWith("skipped: ");

describe("the reach hold across processes", () => {
  test("a hold made by another process holds this one", async () => {
    const home = tempDir();
    await failInChild(home);
    const clock = new FakeClock(NOW + 60_000);
    const calls: RunRequest[] = [];
    const p = proc(home, clock, calls, () => out(0, `${JSON.stringify(LIVE)}\n`, MARK));
    expect(skipped(await p.client.live("a"))).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("a probe whose record cannot be written still ends the hold in its process", async () => {
    const home = tempDir();
    await failInChild(home);
    const clock = new FakeClock(NOW + 1000);
    const calls: RunRequest[] = [];
    let mode: "probe" | "up" = "probe";
    const answer = () =>
      mode === "probe" ? out(0, "", MARK) : out(0, `${JSON.stringify(STARTED)}\n`, MARK);
    expect(skipped(await proc(home, clock, calls, answer).client.live("a"))).toBe(true);
    expect(calls).toHaveLength(0);
    const dir = join(home, "reach", "a");
    const files = readdirSync(dir);
    chmodSync(dir, 0o500);
    try {
      clock.advance(1000);
      await proc(home, clock, calls, answer).transport.exec("a", ["true"], { timeoutMs: PROBE_MS });
      expect(readdirSync(dir)).toEqual(files);
      mode = "up";
      expect<unknown>(await proc(home, clock, calls, answer).client.start("a", REQUEST)).toEqual(
        ok(STARTED),
      );
      expect(calls).toHaveLength(2);
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});
