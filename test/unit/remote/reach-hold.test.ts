import { describe, expect, test } from "bun:test";
import { chmodSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunDeps, RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { ensureRunning } from "../../../src/machines/ensure.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import { machineTransport } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { scriptedProvider } from "../../helpers/fake-provider.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
// hygiene-allow real-deadline: the fakes answer at once; nothing waits on this limit.
const PROBE_MS = 10_000;
const MARK = "devd-remote-started\n";
const ID = "11111111-1111-4111-8111-111111111111";
const HASH = "a".repeat(64);
const MACHINES = {
  a: { ssh: { host: "a.tail.net", user: "dev", key: "/k" } },
  b: { ssh: { host: "b.tail.net", user: "dev", key: "/k" } },
};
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
  secret_hash: HASH,
};
const RESUMED = { result: "resumed", session_id: ID, name: "eng:MOX-9", secret_hash: HASH };

function out(exitCode: number | null, stdout: string, stderr: string, timedOut = false) {
  return ok<RunOutput>({
    pid: 1,
    exitCode,
    signal: null,
    timedOut,
    stdout,
    stderr,
    truncated: false,
    durationMs: 1,
  });
}
const down255 = () => out(255, "", "ssh: connect to host a.tail.net port 22: timed out\n");
const downTimeout = () => out(null, "", "", true);
const reply = (o: object) => out(0, `${JSON.stringify(o)}\n`, MARK);

type Answer = Result<RunOutput, RunError> | Promise<Result<RunOutput, RunError>>;

/** A recording runner whose answer comes from `answer(req)`; it counts the calls per machine. */
function runner(answer: (req: RunRequest) => Answer) {
  const calls: RunRequest[] = [];
  const exec = async (req: RunRequest, _deps?: RunDeps) => {
    calls.push(req);
    return answer(req);
  };
  const on = (m: string) => calls.filter((c) => c.purpose.endsWith(` on ${m}`)).length;
  return { calls, exec, on };
}

/** A new transport and client on the same home, as each `devd poll` process builds. */
function proc(
  home: string,
  clock: FakeClock,
  exec: (req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>,
) {
  const transport = machineTransport({
    machines: () => MACHINES,
    home,
    clock,
    logger: new MemoryLogger(clock),
    exec,
  });
  return { transport, client: workerClient(transport) };
}

function world() {
  return { home: tempDir(), clock: new FakeClock(NOW) };
}

const skipped = (res: { ok: boolean; error?: { kind: string; detail: string } }) =>
  !res.ok && res.error?.kind === "not-run" && res.error.detail.startsWith("skipped: ");

describe("a worker whose command did not start is held", () => {
  test("usage: a timeout without the marker holds the next call", async () => {
    const w = world();
    const r = runner(downTimeout);
    const first = await proc(w.home, w.clock, r.exec).client.usage("a", ID, 5000);
    expect(!first.ok && first.error.kind).toBe("no-answer");
    w.clock.advance(60_000);
    expect(skipped(await proc(w.home, w.clock, r.exec).client.usage("a", ID, 5000))).toBe(true);
    expect(r.calls).toHaveLength(1);
  });

  test("live: exit 255 without the marker holds the next call", async () => {
    const w = world();
    const r = runner(down255);
    await proc(w.home, w.clock, r.exec).client.live("a");
    w.clock.advance(60_000);
    expect(skipped(await proc(w.home, w.clock, r.exec).client.live("a"))).toBe(true);
    expect(r.calls).toHaveLength(1);
  });

  test("the hold ends after 5 minutes", async () => {
    const w = world();
    let up = false;
    const r = runner(() => (up ? reply(LIVE) : down255()));
    await proc(w.home, w.clock, r.exec).client.live("a");
    w.clock.advance(60_000);
    expect(skipped(await proc(w.home, w.clock, r.exec).client.live("a"))).toBe(true);
    w.clock.advance(5 * 60_000);
    up = true;
    expect<unknown>(await proc(w.home, w.clock, r.exec).client.live("a")).toEqual(ok(LIVE));
    await proc(w.home, w.clock, r.exec).client.live("a");
    expect(r.calls).toHaveLength(3);
  });

  test("a failure that began before a probe started its command never holds", async () => {
    const w = world();
    let release: (v: Result<RunOutput, RunError>) => void = () => {};
    const late = new Promise<Result<RunOutput, RunError>>((res) => {
      release = res;
    });
    let captured: () => void = () => {};
    const reached = new Promise<void>((res) => {
      captured = res;
    });
    let mode: "late" | "probe" | "up" | "down" = "late";
    const r = runner((req) => {
      if (mode === "late") {
        captured();
        return late;
      }
      if (mode === "probe") {
        w.clock.advance(1000);
        return out(0, "", MARK);
      }
      if (mode === "down") return down255();
      return req.args?.at(-1)?.includes("'start'") ? reply(STARTED) : reply(RESUMED);
    });
    const p = proc(w.home, w.clock, r.exec);
    const pending = p.client.live("a"); // begins at T0
    await reached;
    w.clock.advance(1000);
    mode = "probe"; // begins at T1, starts its command at T2
    expect((await p.transport.exec("a", ["true"], { timeoutMs: PROBE_MS })).ok).toBe(true);
    w.clock.advance(1000);
    release(down255());
    expect((await pending).ok).toBe(false);
    expect(readdirSync(join(w.home, "reach", "a")).some((f) => f.startsWith("f-"))).toBe(true);
    mode = "up";
    expect<unknown>(await proc(w.home, w.clock, r.exec).client.start("a", REQUEST)).toEqual(
      ok(STARTED),
    );
    expect<unknown>(await proc(w.home, w.clock, r.exec).client.resume("a", ID, "go")).toEqual(
      ok(RESUMED),
    );
    expect(r.calls).toHaveLength(4);
    // A failure that begins after the probe does hold.
    w.clock.advance(1000);
    mode = "down";
    await proc(w.home, w.clock, r.exec).client.live("a");
    expect(skipped(await proc(w.home, w.clock, r.exec).client.start("a", REQUEST))).toBe(true);
    expect(r.calls).toHaveLength(5);
  });

  const probes: { name: string; probe: () => ReturnType<typeof out> }[] = [
    { name: "a timeout with the marker", probe: () => out(null, "", MARK, true) },
    { name: "exit 1 with the marker", probe: () => out(1, "", MARK) },
  ];
  for (const { name, probe } of probes) {
    test(`a direct call that started its command ends the hold: ${name}`, async () => {
      const w = world();
      let mode: "down" | "probe" | "up" = "down";
      const r = runner(() =>
        mode === "down" ? down255() : mode === "probe" ? probe() : reply(LIVE),
      );
      await proc(w.home, w.clock, r.exec).client.live("a");
      w.clock.advance(1000);
      expect(skipped(await proc(w.home, w.clock, r.exec).client.live("a"))).toBe(true);
      expect(r.calls).toHaveLength(1);
      mode = "probe";
      w.clock.advance(1000);
      const res = await proc(w.home, w.clock, r.exec).transport.exec("a", ["true"], {
        timeoutMs: PROBE_MS,
      });
      if (name.startsWith("a timeout")) expect(!res.ok && res.error.kind).toBe("timeout");
      mode = "up";
      w.clock.advance(1000);
      expect<unknown>(await proc(w.home, w.clock, r.exec).client.live("a")).toEqual(ok(LIVE));
      expect(r.calls).toHaveLength(3);
    });
  }

  test("a hold on one worker leaves another running", async () => {
    const w = world();
    const r = runner((req) => (req.purpose.endsWith(" on a") ? down255() : reply(LIVE)));
    await proc(w.home, w.clock, r.exec).client.live("a");
    expect(skipped(await proc(w.home, w.clock, r.exec).client.live("a"))).toBe(true);
    expect<unknown>(await proc(w.home, w.clock, r.exec).client.live("b")).toEqual(ok(LIVE));
    expect([r.on("a"), r.on("b")]).toEqual([1, 1]);
  });

  test("the wake probe runs through a hold and ends it; hq is never held", async () => {
    const w = world();
    let mode: "down" | "up" = "down";
    const r = runner((req) => {
      if (req.cmd !== "ssh") return downTimeout();
      if (mode === "down") return down255();
      return req.args?.at(-1)?.endsWith("'true'") ? out(0, "", MARK) : reply(STARTED);
    });
    const p = proc(w.home, w.clock, r.exec);
    await p.client.live("a");
    expect(skipped(await p.client.live("a"))).toBe(true);
    mode = "up";
    const opened = Store.open(join(tempDir(), "d.db"), w.clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const provider = scriptedProvider({ statuses: ["running"] });
    const woke = await ensureRunning({
      alias: "a",
      provider,
      transport: p.transport,
      store,
      clock: w.clock,
    });
    expect(woke.ok).toBe(true);
    expect<unknown>(await p.client.start("a", REQUEST)).toEqual(ok(STARTED));
    const before = r.calls.length;
    await p.client.live("hq");
    await p.client.live("hq");
    expect(r.calls.length - before).toBe(2);
  });
});

/** Loads the record module inside the test, so a base without it fails by assertion. */
async function record() {
  const mod = await import("../../../src/remote/reach-record.ts").catch(() => null);
  expect(mod).not.toBeNull();
  if (mod === null) throw new Error("no reach record");
  return mod;
}

describe("the reach record keeps its maxima", () => {
  test("a delayed older start record does not lower the newest", async () => {
    const m = await record();
    const home = tempDir();
    m.noteStarted(home, "a", 30);
    m.noteStarted(home, "a", 10);
    m.resetReachMemory();
    expect(readdirSync(join(home, "reach", "a"))).toContain("s-30");
    m.noteFailed(home, "a", 20, 25, "x");
    expect(m.heldReason(home, "a", 26)).toBeNull();
  });

  test("a delayed older failure does not replace the newest", async () => {
    const m = await record();
    const home = tempDir();
    m.noteFailed(home, "a", 20, 25, "newest");
    m.noteFailed(home, "a", 5, 8, "older");
    expect(m.heldReason(home, "a", 30)).toContain("newest");
  });

  test("an unreadable failure record counts as absent", async () => {
    const m = await record();
    const home = tempDir();
    m.noteFailed(home, "a", 20, 25, "x");
    const file = join(home, "reach", "a", "f-20-25");
    chmodSync(file, 0o000);
    try {
      expect(m.heldReason(home, "a", 30)).toBeNull();
    } finally {
      chmodSync(file, 0o600);
    }
  });

  test("an unreadable start record counts as absent", async () => {
    const m = await record();
    const home = tempDir();
    m.noteFailed(home, "a", 20, 25, "x");
    m.noteStarted(home, "a", 30);
    m.resetReachMemory();
    const file = join(home, "reach", "a", "s-30");
    chmodSync(file, 0o000);
    try {
      expect(m.heldReason(home, "a", 40)).not.toBeNull();
    } finally {
      chmodSync(file, 0o600);
    }
  });
});
