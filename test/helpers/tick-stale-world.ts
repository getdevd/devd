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
import { roomyWorker } from "./roomy-worker.ts";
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
];
export const conn = (env: string, done = "Done") => ({
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: env,
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done },
});
const WORKERS = {
  hq: { slots: 4 },
  w1: {
    slots: 9,
    ssh: { host: "w1.net", user: "dev", key: "/keys/id" },
    repos: { p: ["/w1/p"], a: ["/w1/a"], b: ["/w1/b"] },
  },
};
export const H = 3_600_000;
export const ONE = {
  claude_model: "claude-opus-5-5",
  machines: WORKERS,
  connections: { c: conn("K") },
  projects: { p: { repo: "/repo/p", connection: "c" } },
  watchdog: { minutes: 0, idle_minutes: 0 },
};

let seq = 0;
export const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

export type Row = Record<string, unknown>;
export function world(
  config: Record<string, unknown> = ONE,
  trackers: Record<string, FakeTracker> = {},
) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(NOW);
  const first = new FakeTracker(STATES);
  const fakes: Record<string, FakeTracker> = { c: first, ...trackers };
  const { factory } = fakeFactory(fakes);
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const rows: Record<string, Row[]> = {};
  const spawns: { argv: readonly string[]; cwd: string }[] = [];
  const tells: (readonly string[])[] = [];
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
  function seed(
    card: string,
    status: NewSession["status"] = "running",
    project = "p",
    at = 1_000,
    exit: "done" | "stop" | "wall-time" | "blocked" | "idle" | "ended" | null = "done",
  ): string {
    const id = uuid();
    db((s) => {
      s.insertSession({
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project,
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: home,
        status: status === "gone" ? "running" : status,
        started_at: at,
      });
      if (status === "gone") s.recordSessionExit(id, exit);
    });
    if (status !== "gone") runner.statusOf.set(id, ok("running"));
    return id;
  }
  async function tick(over: Partial<CliDeps> = {}) {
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
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      ...over,
      tick: {
        seams: {
          worker: roomyWorker,
          capabilityRun: bareCapabilities,
          scan: async (p) => ({
            exitCode: 0,
            stdout: JSON.stringify({ rows: rows[p] ?? [] }),
            stderr: "",
          }),
          spawn: async (argv, cwd) => {
            spawns.push({ argv, cwd });
            return spawnAnswer(String(argv[3]));
          },
          tell: async (argv) => {
            tells.push(argv);
            return { exitCode: 0, stdout: "", stderr: "" };
          },
          ...over.tick?.seams,
        },
        ...(over.tick?.store === undefined ? {} : { store: over.tick.store }),
      },
    };
    const code = await main(["tick"], deps);
    return { code, err: errText };
  }
  const events = (...kinds: string[]) =>
    db((s): Row[] => s.eventsOfKind(...kinds).map((e) => ({ kind: e.kind, ...e.data })));
  const own = () =>
    events("tick.act", "tick.error", "tick.flag").map((e) => {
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
    tells,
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

export const tl = (w: ReturnType<typeof world>, project = "p") =>
  w.db((s) =>
    s.insertSession({
      session_id: uuid(),
      name: `tl:${project}`,
      role: "tl",
      card_id: null,
      project,
      machine: "hq",
      runtime: "fake",
      handle: "tl",
      cwd: w.home,
      status: "running",
      started_at: 1,
    }),
  );
export const LINE = (card: string, state = "In Progress") =>
  `devd tick: ${card} has been ${state} with no Engineer and no landing for 6 h`;
export const told = (w: ReturnType<typeof world>) =>
  w.tells
    .filter((argv) => String(argv[2]).includes("has been"))
    .map((argv) => ({ to: argv[1], text: argv[2], pane: argv[3] }));
export const kinds = (w: ReturnType<typeof world>, ...k: string[]) => w.events(...k);

/** A world with card A-1 in progress, stale since the first tick. */
export async function stale(card = "A-1") {
  const w = world();
  tl(w);
  w.fake.put(card, "In Progress");
  await w.tick();
  return w;
}
export const at = (w: ReturnType<typeof world>, h: number) =>
  w.clock.advance(h * H - (w.clock.now() - NOW));
