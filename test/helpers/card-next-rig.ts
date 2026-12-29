import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../src/cli/deps.ts";
import { main } from "../../src/cli/router.ts";
import { FakeClock } from "../../src/core/clock.ts";
import type { Connection } from "../../src/core/config.ts";
import { Store } from "../../src/core/store.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { tempDir } from "./tmp.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "DEVD_TEST_KEY",
  states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
};
const config = {
  connections: { one: connection },
  projects: {
    p: { repo: "/o/one", connection: "one", tracker_project: "proj-p" },
    q: { repo: "/o/two", connection: "one", tracker_project: "proj-q" },
  },
};

/** Two projects on one fake tracker and a database file; `devd card` runs in process. */
export function cardNextRig() {
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "queued", name: "Queued" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
    { id: "canceled", name: "Canceled" },
  ]);
  const at = { projectId: "proj-p", projectName: "proj-p" };
  // A-3 ranks first; A-1 ranks last, so only a pin can put it first.
  fake.put("A-1", "Queued", "one", "", { ...at, priority: 4 });
  fake.put("A-2", "Queued", "two", "", { ...at, priority: 3 });
  fake.put("A-3", "Queued", "three", "", { ...at, priority: 1 });
  fake.put("A-4", "Queued", "four", "", { ...at, priority: 2 });
  fake.put("A-5", "Backlog", "idle", "", at);
  fake.put("B-1", "Queued", "other", "", {
    projectId: "proj-q",
    projectName: "proj-q",
    priority: 4,
  });
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(5_000);
  const { factory, built } = fakeFactory({ one: fake });

  async function devd(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY: "sekret", ...env },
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
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }

  const cli = (argv: readonly string[], env: Record<string, string> = {}) =>
    devd(["card", ...argv], env);

  /** Opens the database file, runs `fn` and closes it again: a restart of the store. */
  function withStore<T>(fn: (s: Store) => T): T {
    const store = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return fn(store.value);
    } finally {
      store.value.close();
    }
  }

  function session(
    id: string,
    role: "em" | "tl" | "engineer" | "groomer",
    card: string | null = null,
  ) {
    withStore((s) =>
      s.insertSession({
        session_id: id,
        name: `${role}:${id}`,
        role,
        card_id: card,
        project: "p",
        machine: "m",
        runtime: "claude",
        handle: id,
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
  }

  /** Seeds a session row with a role the schema does not allow, as an older database may hold. */
  function sessionWithOddRole(id: string, role: string) {
    withStore(() => undefined);
    const db = new Database(join(home, ".devd", "devd.db"));
    db.run("PRAGMA ignore_check_constraints = ON");
    db.query(
      `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle, cwd, status, started_at)
       VALUES ($id, $id, $role, NULL, 'p', 'm', 'claude', $id, '/w', 'running', 1)`,
    ).run({ $id: id, $role: role });
    db.close();
  }

  /** Writes the poll env file, where a TL or EM session finds its tracker key. */
  const writePollEnv = (text: string) => writeFileSync(join(home, ".devd", "poll.env"), text);

  /** The stored pin list; asserts first that the store has one, so a base fails by assertion. */
  const pins = (project = "p") =>
    withStore((s) => {
      expect(typeof s.pinnedCards).toBe("function");
      return s.pinnedCards(project);
    });

  /** The ready cards of a project in pick order, from the real `card list --ready`. */
  async function pick(project = "p") {
    const res = await cli(["list", "--ready", "--json", "--project", project]);
    const card = z.object({ id: z.string() });
    return z
      .union([z.array(card), z.object({ cards: z.array(card) })])
      .transform((v) => (Array.isArray(v) ? v : v.cards))
      .parse(JSON.parse(res.out))
      .map((c) => c.id);
  }

  return {
    home,
    factory,
    fake,
    built,
    clock,
    cli,
    devd,
    withStore,
    session,
    sessionWithOddRole,
    writePollEnv,
    pins,
    pick,
  };
}
