import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.ts";
import { main } from "../../src/cli/router.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { ok } from "../../src/core/result.ts";
import { type NewSession, Store } from "../../src/core/store.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import type { CommandResult } from "../../src/tick/types.ts";
import { gitRunner } from "../../src/vcs/git.ts";
import { bareCapabilities } from "./bare-capabilities.ts";
import { FakeSessionRunner } from "./fake-runner.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { FakeTransport } from "./fake-transport.ts";
import { addLiveTl } from "./live-tl.ts";
import { insertOpen } from "./open-card.ts";
import { roomyWorker } from "./roomy-worker.ts";
import { passTodoCards } from "./spec-pass.ts";
import { tempDir } from "./tmp.ts";

export const NOW = 1_800_000_000_000;
export const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-shipped", name: "Shipped", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
  { id: "s-dropped", name: "Dropped", type: "canceled" },
];
export const conn = (env: string, done = "Done", canceled?: string) => ({
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: env,
  states: {
    ready: "Todo",
    in_progress: "In Progress",
    in_review: "In Review",
    done,
    ...(canceled === undefined ? {} : { canceled }),
  },
});
export const WORKERS = {
  hq: { slots: 4 },
  w1: {
    slots: 1,
    ssh: { host: "w1.net", user: "dev", key: "/keys/id" },
    repos: { p: ["/w1/p"], a: ["/w1/a"], b: ["/w1/b"] },
  },
};
export const ONE = {
  claude_model: "claude-opus-5-5",
  machines: WORKERS,
  connections: { c: conn("K") },
  projects: { p: { repo: "/repo/p", connection: "c" } },
  watchdog: { minutes: 0, idle_minutes: 0 },
};

export let seq = 0;
export const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

export type Row = Record<string, unknown>;
export const quiet = (card: string, over: Row = {}): Row => ({
  card_id: card,
  machine: "hq",
  state: "running",
  idle_s: 400,
  tool_running: false,
  attention: "quiet",
  unread_count: 0,
  ...over,
});

/** The fill rules start Engineers only when `tick.auto_spawn` is on. */
function withAutoSpawn(config: Record<string, unknown>) {
  return {
    ...config,
    tick: { auto_spawn: true, ...(typeof config.tick === "object" ? config.tick : {}) },
  };
}

export function world(
  config: Record<string, unknown> = ONE,
  trackers: Record<string, FakeTracker> = {},
) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(withAutoSpawn(config)));
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(NOW);
  const first = new FakeTracker(STATES);
  const fakes: Record<string, FakeTracker> = { c: first, ...trackers };
  const { factory } = fakeFactory(fakes);
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const rows: Record<string, Row[]> = {};
  const spawns: { argv: readonly string[]; cwd: string }[] = [];
  let spawnAnswer: (card: string) => CommandResult = () => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
  });
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  for (const f of Object.values(fakes)) passTodoCards(f, db);
  function seed(
    card: string,
    status: NewSession["status"] = "running",
    project = "p",
    machine = "hq",
    repoKey?: string,
  ): string {
    const id = uuid();
    db((s) => {
      insertOpen(s, {
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project,
        machine,
        runtime: "fake",
        handle: id,
        cwd: home,
        status: "running",
        started_at: 1_000,
        ...(repoKey === undefined ? {} : { repo_key: repoKey }),
      });
      if (status === "gone") s.recordSessionExit(id, "stop");
    });
    if (status !== "gone") {
      runner.statusOf.set(id, ok("running"));
      runner.panes.set(id, "live");
    }
    return id;
  }
  async function tick(over: Partial<CliDeps> = {}) {
    if (typeof config.projects === "object" && config.projects !== null) {
      const leads = db((store) =>
        addLiveTl(store, Object.keys(config.projects ?? {}), clock.now()),
      );
      for (const id of leads.status_.keys()) {
        runner.statusOf.set(id, ok("running"));
        runner.panes.set(id, "live");
      }
      Object.assign(runner, { probeLive: async () => ok(true) });
    }
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, K: "key", K2: "key2" },
      cwd: "/nonexistent",
      out: () => {},
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      // A worker machine answers no pane read, so the audit does not start a real ssh.
      transport: new FakeTransport([]),
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      ...over,
      tick: {
        seams: {
          scan: async (p) => ({
            exitCode: 0,
            stdout: JSON.stringify({ rows: rows[p] ?? [] }),
            stderr: "",
          }),
          worker: roomyWorker,
          capabilityRun: bareCapabilities,
          spawn: async (argv, cwd) => {
            spawns.push({ argv, cwd });
            return spawnAnswer(String(argv[3]));
          },
          ...over.tick?.seams,
        },
        ...(over.tick?.store === undefined ? {} : { store: over.tick.store }),
        ...(over.tick?.ctx === undefined ? {} : { ctx: over.tick.ctx }),
      },
    };
    const code = await main(["tick"], deps);
    return { code, err: errText };
  }
  const events = (...kinds: string[]) =>
    db((s): Row[] => s.eventsOfKind(...kinds).map((e) => ({ kind: e.kind, ...e.data })));
  const own = () =>
    events("tick.act", "tick.error", "tick.flag", "tick.skip").map((e) => {
      const { text: _t, ...rest } = e;
      return rest;
    });
  const ids = new Map<string, string>();
  return {
    ids,
    fake: first,
    fakes,
    seed,
    tick,
    rows,
    spawns,
    runner,
    db,
    events,
    own,
    clock,
    home,
    answer: (f: (card: string) => CommandResult) => {
      spawnAnswer = f;
    },
  };
}

export const stopAct = (id: string, card: string) => ({
  kind: "tick.act",
  key: `stop:${id}`,
  card,
  session: id,
  action: "stop",
});
export const spawnAct = (card: string) => ({
  kind: "tick.act",
  key: `spawn:${card}`,
  card,
  session: null,
  action: "spawn",
});
export const refusal = (code: string): CommandResult => ({
  exitCode: 1,
  stdout: "",
  stderr: `devd spawn: refused ${code}: no room. Valid: x. Next: y\n`,
});
export const argvOf = (card: string, p = "p") => [
  "spawn",
  "engineer",
  "--card",
  card,
  "--project",
  p,
  "--no-hq",
];

/** A store wrapper whose `appendEvent` throws for events of `kind`. */
export const failing = (kind: string, times = Number.POSITIVE_INFINITY) => {
  let left = times;
  return (s: Store): Store =>
    new Proxy(s, {
      get(t, prop) {
        if (prop === "appendEvent")
          return (k: string, data: Parameters<Store["appendEvent"]>[1]) => {
            if (k === kind && left > 0) {
              left--;
              throw new Error("disk full");
            }
            return t.appendEvent(k, data);
          };
        const v = Reflect.get(t, prop);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
};

export const ok0 = (): CommandResult => ({ exitCode: 0, stdout: "", stderr: "" });
