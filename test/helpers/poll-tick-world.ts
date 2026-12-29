import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.ts";
import { main } from "../../src/cli/router.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { type ExitReason, type NewSession, Store } from "../../src/core/store.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import type { TickSeams } from "../../src/tick/types.ts";
import { gitRunner } from "../../src/vcs/git.ts";
import { bareCapabilities } from "./bare-capabilities.ts";
import { fakeProviders } from "./fake-provider.ts";
import { FakeSessionRunner } from "./fake-runner.ts";
import { ran } from "./fake-transport.ts";
import { cleanOutsideRead, routedTransport } from "./fake-worker.ts";
import { noGcloudExec } from "./no-gcloud-exec.ts";
import { insertOpen } from "./open-card.ts";
import { fakeProbe } from "./preflight.ts";
import { tempDir } from "./tmp.ts";

export const NOW = 1_800_000_000_000;
export const CONFIG = {
  claude_model: "claude-opus-5-5",
  projects: { p: { repo: "/r/o/p" } },
  machines: {
    hq: { slots: 4 },
    vm: { slots: 2, ssh: { host: "vm.net", user: "dev", key: "/keys/k" } },
  },
};
export const STALE = (m: number) =>
  `BLOCKED: devd tick has not run for ${m} minutes; check devd poll output for warnings`;

let seq = 0;
export const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

export type Spec = {
  readonly card: string;
  readonly role?: "engineer" | "tl";
  readonly machine?: string;
  readonly exit?: ExitReason | null;
  readonly block?: "cap" | "rebase";
  readonly unread?: boolean;
};

const OPERATIONS = {
  cap: { kind: "review.refused", data: { reason: "cap-reached" } },
  rebase: { kind: "ship.call", data: { outcome: "refused", reason: "rebase-conflict: x" } },
};

function seedBlock(s: Store, id: string, spec: Spec): void {
  if (spec.block === undefined) return;
  const op = OPERATIONS[spec.block];
  s.appendEvent(op.kind, { card: spec.card, ...op.data });
  s.appendEvent("card.blocked", { session: id, card: spec.card, reason: "R" });
}

export function world(config: Record<string, unknown> = CONFIG) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const writeConfig = (c: Record<string, unknown>) =>
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(c));
  writeConfig(config);
  const clock = new FakeClock(NOW);
  const cwd = tempDir();
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const transport = routedTransport((c) => {
    const clean = cleanOutsideRead(c.argv);
    if (clean !== undefined) return ran(0, clean);
    if (!c.argv.includes("resume")) return ran(0, "{}");
    const body: { session_id?: string } = JSON.parse(c.opts.stdin ?? "{}");
    return ran(
      0,
      JSON.stringify({
        result: "resumed",
        session_id: body.session_id ?? "",
        name: "eng:A-1",
        secret_hash: "a".repeat(64),
      }),
    );
  });

  function seed(spec: Spec): string {
    const id = uuid();
    const role = spec.role ?? "engineer";
    db((s) => {
      insertOpen(s, {
        session_id: id,
        name: role === "tl" ? "tl:p" : `eng:${spec.card}`,
        role,
        card_id: role === "tl" ? null : spec.card,
        project: "p",
        machine: spec.machine ?? "hq",
        runtime: "fake",
        handle: id,
        cwd,
        status: "running",
        started_at: NOW,
      } satisfies NewSession);
      seedBlock(s, id, spec);
      s.recordSessionExit(id, spec.exit ?? null);
      if (spec.unread)
        s.addMessage({
          kind: "session-tell",
          type: "message",
          from: "x",
          to: role === "tl" ? "tl:p" : `eng:${spec.card}`,
          text: "hi",
        });
    });
    return id;
  }

  async function command(
    args: readonly string[],
    seams: Partial<TickSeams> = {},
    over: Partial<CliDeps> = {},
  ) {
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
      exec: noGcloudExec,
      ...over,
      tick: { seams: { capabilityRun: bareCapabilities, ...seams }, ...over.tick },
    };
    // A throw that escapes poll is a result, so a test fails by assertion, not by the throw.
    const code = await main(args, deps).catch((e: unknown) => {
      errText += `uncaught: ${e instanceof Error ? e.message : String(e)}\n`;
      return -1;
    });
    return { code, out, err: errText };
  }

  const poll = (seams: Partial<TickSeams> = {}, over: Partial<CliDeps> = {}) =>
    command(["poll"], seams, over);

  const events = (kind: string) =>
    db((s) => s.eventsOfKind(kind).map((e): Ev => ({ ...e.data, id: e.id, at: e.at })));
  const tells = (to: string) =>
    db((s) => s.messagesOf([to])).filter(
      (m) => m.from_addr === "poll" && m.message_kind !== "login-missing",
    );
  const resumes = () => runner.resumes.map((r) => r.spec.firstMessage);
  const causes = () => events("session.auto-resume").map((e) => e.cause);
  return {
    home,
    seed,
    poll,
    command,
    events,
    tells,
    resumes,
    causes,
    db,
    runner,
    clock,
    writeConfig,
  };
}

export type Ev = { id: number; at: number; [field: string]: unknown };
export type W = ReturnType<typeof world>;

/** Polls `n` times, `gaps[i]` seconds after the previous start; returns the poll numbers with a beat. */
export async function cadence(w: W, gaps: readonly number[]): Promise<number[]> {
  const beaten: number[] = [];
  for (let i = 0; i < gaps.length; i++) {
    w.clock.advance((gaps[i] ?? 0) * 1000);
    const before = w.events("tick.beat").length;
    await w.poll();
    if (w.events("tick.beat").length > before) beaten.push(i);
  }
  return beaten;
}

export const steady = (n: number) => Array.from({ length: n }, (_, i) => (i === 0 ? 0 : 60));

/** A `deps.tick` hook that makes the pass itself throw, before any event of it. */
export const PASS_THROWS = {
  store: () => {
    throw new Error("pass exploded");
  },
};

const LIVE = '{"result":"ok","sessions":[],"foreign":[],"load1":0.1,"cores":4}';
const MACHINE_CONFIG = {
  slots: 1,
  ssh: { host: "vm.tail.net", user: "dev", key: "/keys/id" },
  provider: {
    kind: "gce",
    project: "p",
    zone: "z",
    instance: "vm1",
    account: "a@b.c",
    tailscale: true,
  },
};

export const peerExec: NonNullable<CliDeps["exec"]> = async (req) => {
  if (req.cmd !== "tailscale" || JSON.stringify(req.args) !== '["status","--json"]') {
    throw new Error(`unexpected exec: ${req.cmd} ${req.args?.join(" ")}`);
  }
  return {
    ok: true,
    value: {
      pid: 0,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: '{"Peer":{}}',
      stderr: "",
      truncated: false,
      durationMs: 0,
    },
  };
};

/** A world with a gone TL and an idle machine (the sweep stops it). */
export function observed(extra: Record<string, unknown> = {}) {
  const w = world({
    claude_model: "claude-opus-5-5",
    projects: { p: { repo: "/r/o/p" } },
    machines: { vm: MACHINE_CONFIG },
    ...extra,
  });
  w.seed({ card: "", role: "tl" });
  w.db((s) =>
    s.setMachinePower({
      machine: "vm",
      state: "running",
      changed_at: 0,
      idle_polls: 15,
      idle_since: 0,
    }),
  );
  const providers = fakeProviders({ vm1: "running" });
  const execCalls: string[] = [];
  const exec: NonNullable<CliDeps["exec"]> = async (req, deps) => {
    // The unlisted-VM check of the tick lists the cloud project; it finds no VM here.
    if (req.cmd === "gcloud") {
      const empty = await peerExec({ ...req, cmd: "tailscale", args: ["status", "--json"] }, deps);
      return empty.ok ? { ok: true, value: { ...empty.value, stdout: "[]" } } : empty;
    }
    execCalls.push([req.cmd, ...(req.args ?? [])].join(" "));
    return peerExec(req, deps);
  };
  const over = {
    providers: providers.factory,
    transport: routedTransport((c) => ran(0, cleanOutsideRead(c.argv) ?? LIVE)),
    exec,
  };
  // One read for the sweep, and one more when the session check runs: its usage reads ask
  // the machine's power state before they read a gone row there.
  const stops = (reads = 2) => {
    expect(execCalls).toEqual(Array.from({ length: reads }, () => "tailscale status --json"));
    return providers.calls.filter((c) => c.method === "stop").length;
  };
  return { w, over, stops };
}
