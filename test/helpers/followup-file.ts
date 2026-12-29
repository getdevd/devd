import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.ts";
import { main } from "../../src/cli/router.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { Store } from "../../src/core/store.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { tempDir } from "./tmp.ts";

/** Shared setup for the `devd followup file` tests: two connections, fakes, a temp store. */
const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const config = {
  connections: {
    one: { kind: "linear", workspace: "w", team: "A", api_key_env: "K1", states },
    two: { kind: "linear", workspace: "w2", team: "A", api_key_env: "K2", states },
  },
  projects: {
    p1: { repo: "/r/o/one", connection: "one" },
    p2: { repo: "/r/o/two", connection: "two" },
  },
};
const WITH_BACKLOG = [
  { id: "b1", name: "Backlog", type: "backlog" },
  { id: "t1", name: "Todo", type: "unstarted" },
];
export const NO_BACKLOG = [
  { id: "b1", name: "Backlog", type: "unstarted" },
  { id: "t1", name: "Todo", type: "unstarted" },
];
export const KEY = "k1";

export function setup(oneStates = WITH_BACKLOG) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const one = new FakeTracker(oneStates);
  const two = new FakeTracker(WITH_BACKLOG);
  one.put("A-1", "Todo");
  two.put("A-1", "Todo");
  const { factory } = fakeFactory({ one, two });
  const clock = new FakeClock(0);
  const dbPath = join(home, ".devd", "devd.db");
  async function cli(argv: readonly string[], extra: Partial<CliDeps> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, K1: KEY, K2: "k2" },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
      ...extra,
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  function rows(): Record<string, unknown>[] {
    const db = new Database(dbPath, { readonly: true });
    try {
      return db.query<Record<string, unknown>, []>("SELECT * FROM followups ORDER BY id").all();
    } finally {
      db.close();
    }
  }
  /** Adds a follow-up at the current clock time; `status` seeds a filing, filed or dropped row. */
  function seed(
    text: string,
    status: "open" | "filing" | "filed" | "dropped" = "open",
    connection = "one",
  ): number {
    const store = Store.open(dbPath, clock);
    if (!store.ok) throw new Error("store");
    try {
      const id = store.value.addFollowup(connection, "A-1", text);
      if (status === "filing") store.value.claimFollowup(connection, id, false);
      if (status === "filed") {
        const c = store.value.claimFollowup(connection, id, false);
        if (c.ok) store.value.finishFiling(connection, id, c.token, "FAKE-100");
      }
      if (status === "dropped") store.value.dropFollowup(connection, id, "no");
      return id;
    } finally {
      store.value.close();
    }
  }
  /** Files with the given flags only: a test of the required flags passes its own. */
  const fileRaw = (...a: string[]) => cli(["followup", "file", ...a, "--project", "p1"]);
  /** Files with a type and a priority, which `devd followup file` requires. */
  const file = (...a: string[]) => fileRaw(...a, "--type", "bug", "--priority", "medium");
  return { home, one, two, clock, cli, rows, seed, file, fileRaw };
}

export const newCards = (t: FakeTracker) =>
  [...t.cards.keys()].filter((k) => k.startsWith("FAKE-"));
export const createCalls = (t: FakeTracker) => t.calls.filter((c) => c.op === "createCard").length;

export type Gate = { readonly promise: Promise<void>; readonly open: () => void };

export function gate(): Gate {
  let open = () => {};
  const promise = new Promise<void>((r) => {
    open = r;
  });
  return { promise, open };
}
