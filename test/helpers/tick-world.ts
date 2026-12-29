import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.ts";
import { main } from "../../src/cli/router.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { err } from "../../src/core/result.ts";
import { type ExitReason, type NewSession, Store } from "../../src/core/store.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import type { CommandResult, TickSeams } from "../../src/tick/types.ts";
import { gitRunner } from "../../src/vcs/git.ts";
import { FakeSessionRunner } from "./fake-runner.ts";
import { ran } from "./fake-transport.ts";
import { routedTransport } from "./fake-worker.ts";
import { insertOpen } from "./open-card.ts";
import { roomyWorker } from "./roomy-worker.ts";
import { tempDir } from "./tmp.ts";

export const NOW = 1_800_000_000_000;
export const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
export const conn = (env: string) => ({
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: env,
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});
export const KEY = "/keys/k";
export const CONFIG = {
  claude_model: "claude-opus-5-5",
  projects: { p: { repo: "/r/o/p" } },
  watchdog: { minutes: 0, idle_minutes: 0 },
  machines: { hq: { slots: 4 }, vm: { slots: 2, ssh: { host: "vm.net", user: "dev", key: KEY } } },
};
export const TWO_PROJECTS = {
  ...CONFIG,
  projects: { p: { repo: "/r/o/p" }, q: { repo: "/r/o/q" } },
};
export const CAP_MESSAGE =
  "The review cap for A-1 was raised. Fix the open findings, then run devd verify, devd review and devd ship. If you still have an open question, run devd stuck with it.";

let seq = 0;
export const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

export type Block = "cap" | "rebase-cap" | "rebase" | "other" | "no-operation";
type Spec = {
  readonly card: string;
  readonly project?: string;
  readonly machine?: string;
  readonly status?: NewSession["status"];
  readonly exit?: ExitReason | null;
  readonly block?: Block;
  readonly reason?: string;
  readonly unread?: boolean;
  readonly done?: boolean;
  readonly statusFails?: boolean;
};

/** The operation event that comes before a block of each kind. */
const OPERATIONS: Record<Block, { kind: string; data: Record<string, string> } | null> = {
  cap: { kind: "review.refused", data: { reason: "cap-reached" } },
  "rebase-cap": { kind: "review.refused", data: { reason: "rebase-cap-reached" } },
  rebase: { kind: "ship.call", data: { outcome: "refused", reason: "rebase-conflict: x" } },
  other: { kind: "review.call", data: {} },
  "no-operation": null,
};

type Ev = { id: number; kind: string; [field: string]: unknown };

/**
 * The allow-list; `scan` is the call `devd scan` makes for a machine's live rows, and on this
 * host it reads `status`, `activity`, `idle` and `pane` of each. `loadedUnits` and
 * `machineSessions` are the two lists of the check of HQ's units.
 */
const ALLOWED = new Set([
  "start",
  "probeLive",
  "resume",
  "stop",
  "status",
  "keys",
  "type",
  "scan",
  "activity",
  "idle",
  "pane",
  "loadedUnits",
  "machineSessions",
]);

/** The fake runner behind a guard: a method outside the allow-list throws. */
function guarded(real: FakeSessionRunner): FakeSessionRunner {
  return new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (!ALLOWED.has(String(prop))) {
        return () => {
          throw new Error(`tick called ${String(prop)}`);
        };
      }
      return value.bind(target);
    },
  });
}

function seedBlock(s: Store, id: string, spec: Spec): void {
  if (spec.block === undefined) return;
  const operation = OPERATIONS[spec.block];
  if (operation !== null) s.appendEvent(operation.kind, { card: spec.card, ...operation.data });
  s.appendEvent("card.blocked", { session: id, card: spec.card, reason: spec.reason ?? "R" });
}

export function world(config: Record<string, unknown> = CONFIG) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(NOW);
  const worktrees = tempDir();
  const open = () => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const db = <T>(body: (s: Store) => T): T => {
    const s = open();
    try {
      return body(s);
    } finally {
      s.close();
    }
  };
  // A resumed session's hooks call devd; the scripted session answers them with nothing.
  const real = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const runner = guarded(real);
  const transport = routedTransport((c) => {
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
  const ids = new Map<string, string>();

  function seed(spec: Spec): string {
    const id = uuid();
    const machine = spec.machine ?? "hq";
    const status = spec.status ?? "gone";
    const cwd = join(worktrees, spec.card);
    mkdirSync(cwd, { recursive: true });
    db((s) => {
      insertOpen(s, {
        session_id: id,
        name: `eng:${spec.card}`,
        role: "engineer",
        card_id: spec.card,
        project: spec.project ?? "p",
        machine,
        runtime: "fake",
        handle: id,
        cwd,
        status: "running",
        started_at: 1_000,
      });
      seedBlock(s, id, spec);
      if (status === "gone") s.recordSessionExit(id, spec.exit ?? null);
      if (spec.unread)
        s.addMessage({
          kind: "session-tell",
          type: "message",
          from: "tl:p",
          to: `eng:${spec.card}`,
          text: "hi",
        });
      if (spec.done) s.appendEvent("card.done", { card: spec.card });
    });
    if (status === "running") real.panes.set(id, "live");
    if (spec.statusFails)
      real.statusOf.set(id, err({ kind: "status-failed", detail: "ssh: no route" }));
    ids.set(`${spec.card}/${machine}/${ids.size}`, id);
    return id;
  }

  async function tick(
    argv: readonly string[] = ["tick"],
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
      which: () => null,
      tracker: () => {
        throw new Error("tick builds no tracker");
      },
      reviewer: () => {
        throw new Error("tick builds no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("tick builds no code host");
      },
      readStdin: async () => "",
      transport,
      ...over,
      tick: { seams: { worker: roomyWorker, ...seams }, ...over.tick },
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }

  /** All tick.* events but beats, in order, as `{kind, ...data}`; timings are in the log, not here. */
  const ticks = (): Ev[] =>
    db((s) =>
      s
        .listEvents()
        .filter((e) => e.kind.startsWith("tick.") && e.kind !== "tick.beat")
        // The audit's wait for a free slot is bookkeeping these tests do not cover.
        .filter((e) => !(e.kind === "tick.audit" && e.data.check === "idle-slot"))
        // The blocker step's count event has its own test.
        .filter((e) => e.kind !== "tick.blocker")
        .map((e) => ({ id: e.id, kind: e.kind, ...e.data })),
    );
  // `tick.start-skipped` records why a start rule did not run; these cases assert on the rest.
  // The own-share records (`tick.own-shares`, `tick.own-step`, `tick.maintenance`) are the
  // evidence of the HQ order check and are no part of what these tests read.
  const without = (kinds: readonly string[]) =>
    ticks()
      .filter(
        (e) =>
          !kinds.includes(e.kind) &&
          e.kind !== "tick.start-skipped" &&
          e.kind !== "tick.stage-backfill" &&
          e.kind !== "tick.own-shares" &&
          e.kind !== "tick.done-cleanup" &&
          e.kind !== "tick.own-step" &&
          e.kind !== "tick.maintenance" &&
          // The list of the units on HQ is no part of what these tests read.
          !(e.kind === "tick.orphan-check" && e.machine === "hq"),
      )
      .map(({ id: _id, ...rest }) => rest);
  const kind = (k: string) => ticks().filter((e) => e.kind === k);
  const eventsOf = (k: string): Ev[] =>
    db((s) => s.eventsOfKind(k).map((e) => ({ id: e.id, kind: e.kind, ...e.data })));
  const messages = () => real.resumes.map((r) => r.spec.firstMessage);
  const raw = (sql: string) => {
    const d = new Database(dbPath);
    try {
      d.exec(sql);
    } finally {
      d.close();
    }
  };
  return {
    seed,
    tick,
    ticks,
    without,
    kind,
    eventsOf,
    db,
    real,
    messages,
    raw,
    home,
    dbPath,
    clock,
    transport,
    ids,
  };
}

/** A raise-cap seam that answers with `exitCode` and, on 0, appends the receipt as `raiseCapBy` does. */
export function raiser(w: ReturnType<typeof world>, exitCode: number, calls: string[] = []) {
  return async (card: string): Promise<CommandResult> => {
    calls.push(card);
    if (exitCode === 0) w.db((s) => s.appendEvent("review.cap-raised", { card, cap: 6 }));
    return {
      exitCode,
      stdout: "",
      stderr: exitCode === 3 ? "refused review-cap-limit: the cap is 30\n" : exitCode ? "boom" : "",
    };
  };
}

export const gone = (card: string, over: Partial<Spec> = {}): Spec => ({ card, ...over });

/** A resume keeps its original message and appends one continuation section. */
export function expectResume(messages: readonly string[], expected: string) {
  expect(messages).toHaveLength(1);
  const [message, facts, ...extra] = (messages[0] ?? "").split("\n\nContinuation facts:\n");
  expect(message).toBe(expected);
  expect(extra).toEqual([]);
  expect(facts).toContain("Review: unknown; run devd review --card A-1");
  expect(facts).toContain("Delivery: unknown; the card has not landed");
}

/** The real scan, run as the default seam runs it. */
export async function realScan(
  w: ReturnType<typeof world>,
  project: string,
): Promise<CommandResult> {
  let stdout = "";
  let stderr = "";
  const exitCode = await main(
    ["scan", "--tl", project, "--json"],
    baseDeps(
      w,
      (t) => (stdout += t),
      (t) => (stderr += t),
    ),
  );
  return { exitCode, stdout, stderr };
}

function baseDeps(
  w: ReturnType<typeof world>,
  out: (t: string) => void,
  errOut: (t: string) => void,
): CliDeps {
  return {
    clock: w.clock,
    env: { HOME: w.home },
    cwd: "/nonexistent",
    out,
    err: errOut,
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => w.real,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    transport: w.transport,
  };
}
