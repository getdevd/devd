import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { TransportError } from "../../../src/remote/transport.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { routedTransport } from "../../helpers/fake-worker.ts";
import { logRecords } from "../../helpers/log-records.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SILENT_MS = 30_000;
const NOW = 1_800_000_000_000;
const MACHINES = ["vm1", "vm2", "vm3"];

const machineConfig = (instance: string) => ({
  slots: 4,
  ssh: { host: `${instance}.net`, user: "dev", key: "/keys/k" },
  provider: { kind: "gce", project: "p", zone: "z", instance, account: "a@b.c", tailscale: true },
});

const peerExec: NonNullable<CliDeps["exec"]> = async (req, deps) => {
  const stdout = req.cmd === "gcloud" ? "[]" : '{"Peer":{}}';
  void deps;
  return {
    ok: true,
    value: {
      pid: 0,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout,
      stderr: "",
      truncated: false,
      durationMs: 0,
    },
  };
};

let seq = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

/** A pass over three machines that all know the snapshot command, with `perMachine` sessions each. */
function world(perMachine: number, opts: { silent?: string; old?: string } = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const config = {
    claude_model: "claude-opus-5-5",
    log_path: join(home, ".devd", "devd.log"),
    projects: { p: { repo: "/r/o/p" } },
    machines: {
      hq: { slots: 4 },
      vm1: machineConfig("i1"),
      vm2: machineConfig("i2"),
      vm3: machineConfig("i3"),
    },
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(NOW);
  const cwd = tempDir();
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const onMachine = new Map<string, string[]>();
  for (const machine of MACHINES) {
    onMachine.set(machine, []);
    store.setMachinePower({
      machine,
      state: "running",
      changed_at: 0,
      idle_polls: 0,
      idle_since: null,
    });
    for (let i = 0; i < perMachine; i++) {
      const id = uuid();
      onMachine.get(machine)?.push(id);
      store.insertSession({
        session_id: id,
        name: `eng:${machine}-${i}`,
        role: "engineer",
        card_id: null,
        project: "p",
        machine,
        runtime: "fake",
        handle: id,
        cwd,
        status: "running",
        started_at: NOW - 60_000,
      } satisfies NewSession);
    }
  }
  // The hourly login check is not due.
  store.appendEvent("login.check", { results: { hq: "logged-in" } });
  store.close();

  const sent: string[] = [];
  const snapshotOf = (machine: string) => ({
    result: "ok",
    lines: 200,
    sessions: (onMachine.get(machine) ?? []).map((id) => ({
      session_id: id,
      name: "n",
      status: { result: "running", session_id: id, name: "n", handle: id, cwd },
      activity: { result: "ok", session_id: id, quiet_s: 1, tool_running: false },
      idle: { result: "ok", session_id: id, idle_s: null },
      pane: { result: "ok", text: "working" },
      usage: { result: "ok", session_id: id, usage: null },
      buckets: { result: "ok", session_id: id, buckets: null },
      messages: { result: "ok", session_id: id, messages: null },
      messages_since: null,
      head: "abc",
      branch: "devd/x",
    })),
    foreign: [],
    load1: 0.1,
    cores: 4,
    disk: { percent: 10, available_bytes: 1_000_000_000_000 },
    verify_checked: [],
    verify_live: [],
  });
  /** The reply of the one-session verbs, as a worker's own devd gives it. */
  const singleOf = (machine: string, verb: string | undefined, stdin: string) => {
    const snap = snapshotOf(machine);
    const body: { session_id?: string; session_ids?: string[] } = JSON.parse(stdin || "{}");
    const row = (id: string | undefined) => snap.sessions.find((x) => x.session_id === id);
    switch (verb) {
      case "scan":
        return {
          result: "ok",
          sessions: (body.session_ids ?? []).map((id) => {
            const r = row(id);
            return {
              session_id: id,
              status: r?.status,
              activity: r?.activity,
              idle: r?.idle,
              pane: r?.pane,
            };
          }),
        };
      case "status":
        return row(body.session_id)?.status;
      case "usage":
        return row(body.session_id)?.usage;
      case "buckets":
        return row(body.session_id)?.buckets;
      case "messages":
        return row(body.session_id)?.messages;
      default:
        return {};
    }
  };
  const liveOf = (machine: string) => ({
    result: "ok",
    sessions: (onMachine.get(machine) ?? []).map((id) => ({ session_id: id, name: "n" })),
    foreign: [],
    load1: 0.1,
    cores: 4,
  });
  /** What the machine answers to a snapshot: nothing, no such command, or the snapshot. */
  const snapshotAnswer = (machine: string) => {
    if (machine === opts.silent)
      return err<TransportError>({ kind: "timeout", timeoutMs: SILENT_MS });
    if (machine === opts.old)
      return ran(2, "", "devd worker: unknown command\nusage: devd worker\n");
    return ran(0, JSON.stringify(snapshotOf(machine)));
  };
  const transport = routedTransport((c) => {
    // The version probe of the health step is not a read of the session pass.
    if (c.argv.join(" ") === "devd --version") return ran(1, "");
    const verb = c.argv[0] === "devd" && c.argv[1] === "worker" ? c.argv[2] : undefined;
    sent.push(verb === undefined ? `${c.machine}: ${c.argv.join(" ")}` : `${c.machine}: ${verb}`);
    if (verb === "snapshot") return snapshotAnswer(c.machine);
    if (verb === "live") return ran(0, JSON.stringify(liveOf(c.machine)));
    return ran(0, JSON.stringify(singleOf(c.machine, verb, c.opts.stdin ?? "")));
  });
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const providers = fakeProviders({ i1: "running", i2: "running", i3: "running" });

  async function poll() {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: (c) => (c === "claude" ? "/bin/claude" : null),
      probe: fakeProbe(),
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      transport,
      providers: providers.factory,
      exec: peerExec,
      // The hourly capability checks are not a read of the session pass.
      tick: { seams: { capabilityRun: async () => ({}) } },
    };
    const code = await main(["poll"], deps).catch((e: unknown) => {
      errText += `uncaught: ${e instanceof Error ? e.message : String(e)}\n`;
      return -1;
    });
    return { code, out, err: errText };
  }
  const rows = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return s.value.listSessions().map((r) => ({ machine: r.machine, status: r.status }));
    } finally {
      s.value.close();
    }
  };
  return { home, sent, poll, rows, logPath: join(home, ".devd", "devd.log") };
}

describe("a poll pass reads each machine once", () => {
  test.each([2, 4])("%d sessions per machine send 3 snapshots and 3 live calls", async (n) => {
    const w = world(n);
    const r = await w.poll();
    expect(r.err).not.toContain("uncaught");
    const count = (verb: string) => w.sent.filter((l) => l.endsWith(`: ${verb}`)).length;
    expect(w.sent.filter((l) => l.endsWith(": snapshot")).sort()).toEqual([
      "vm1: snapshot",
      "vm2: snapshot",
      "vm3: snapshot",
    ]);
    expect(count("live")).toBe(3);
    expect(w.sent.filter((l) => !l.endsWith(": snapshot") && !l.endsWith(": live"))).toEqual([]);
    const line = logRecords(w.logPath, "pass_calls")[0];
    expect(line).toMatchObject({
      snapshot_first: 3,
      snapshot_after_write: 0,
      live: 3,
      older_worker: 0,
    });
    expect(line?.workers).toEqual([
      { machine: "vm1", first_read: "snapshot" },
      { machine: "vm2", first_read: "snapshot" },
      { machine: "vm3", first_read: "snapshot" },
    ]);
  });
});

describe("a machine that gives no answer, or knows no snapshot command", () => {
  test("a silent machine is unknown for the pass: no retry, no gone, live kept", async () => {
    const w = world(2, { silent: "vm2" });
    const r = await w.poll();
    expect(r.err).not.toContain("uncaught");
    const of = (m: string) => w.sent.filter((l) => l.startsWith(`${m}: `));
    expect(of("vm2").filter((l) => l.endsWith(": snapshot"))).toHaveLength(1);
    expect(of("vm2").filter((l) => !l.endsWith(": snapshot") && !l.endsWith(": live"))).toEqual([]);
    expect(of("vm1").filter((l) => l.endsWith(": snapshot"))).toHaveLength(1);
    expect(of("vm3").filter((l) => l.endsWith(": snapshot"))).toHaveLength(1);
    expect(w.rows().filter((x) => x.status === "gone")).toEqual([]);
    const line = logRecords(w.logPath, "pass_calls")[0];
    expect(line?.workers).toContainEqual({ machine: "vm2", first_read: "no_answer" });
  });

  test("an older worker is read with single calls and one line names it", async () => {
    const w = world(2, { old: "vm2" });
    const r = await w.poll();
    expect(r.err).not.toContain("uncaught");
    const mine = w.sent.filter((l) => l.startsWith("vm2: "));
    expect(mine.filter((l) => l.endsWith(": snapshot"))).toHaveLength(1);
    expect(
      mine.filter((l) => !l.endsWith(": snapshot") && !l.endsWith(": live")).length,
    ).toBeGreaterThan(0);
    expect(
      w.sent.filter(
        (l) => l.startsWith("vm1: ") && !l.endsWith(": snapshot") && !l.endsWith(": live"),
      ),
    ).toEqual([]);
    const lines = logRecords(w.logPath, "message").filter((x) => String(x.text).includes("vm2"));
    expect(lines.map((x) => x.text).join("\n")).toContain("snapshot command");
    const line = logRecords(w.logPath, "pass_calls")[0];
    expect(line?.workers).toContainEqual({ machine: "vm2", first_read: "older_worker" });
    expect(Number(line?.older_worker)).toBeGreaterThan(0);
  });
});
