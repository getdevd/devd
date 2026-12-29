/** One repo has one absolute form: `repo` and `repos.<key>.path` in two spellings name one checkout. */
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { cardWorktree } from "../../../src/cli/repo-folder.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { validateConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const home = homedir();
const conn = {
  one: {
    kind: "linear",
    workspace: "personal",
    team: "MOX",
    api_key_env: "LINEAR_API_KEY",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  },
};

test("a repos path in another folder than the repo of the same key is still refused", () => {
  const loaded = validateConfig("c.json", {
    connections: conn,
    projects: { x: { repo: `${home}/x`, connection: "one", repos: { x: { path: "~/other" } } } },
  });
  expect(loaded.ok).toBe(false);
  expect(JSON.stringify(loaded)).toContain("repository key x already names a different checkout");
});

test("a relative repos path is a config error", () => {
  const loaded = validateConfig("c.json", {
    connections: conn,
    projects: { x: { repo: `${home}/x`, connection: "one", repos: { z: { path: "z" } } } },
  });
  expect(JSON.stringify(loaded)).toContain("expected an absolute or ~/ path");
});

test("of two worktrees of one card, the primary repo's is picked though its path is spelled `~/x/`", () => {
  const dir = tempDir("repo-forms-");
  const mine = join(dir, "x-wt");
  const other = join(dir, "y-wt");
  mkdirSync(mine);
  mkdirSync(other);
  const loaded = validateConfig("c.json", {
    connections: conn,
    projects: {
      x: {
        repo: `${home}/x`,
        connection: "one",
        repos: { x: { path: "~/x/" }, y: { path: `${home}/y` } },
      },
    },
  });
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) return;
  const config = loaded.value;
  const opened = Store.open(join(dir, "d.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const card = LinearId.parse("MOX-1");
  store.insertSession({
    session_id: "s",
    name: "eng:MOX-1",
    role: "engineer",
    card_id: card,
    project: "x",
    machine: "hq",
    runtime: "claude",
    handle: "s",
    cwd: mine,
    status: "running",
    started_at: 1,
  });
  const worktrees: [string, string][] = [
    ["y", other],
    ["x", mine],
  ];
  for (const [key, path] of worktrees)
    store.recordWorktree({
      card_id: card,
      machine: "hq",
      path,
      branch: "devd/MOX-1",
      repo_key: key,
      created_at: 1,
    });
  const deps: Pick<CliDeps, "env" | "clock"> = { env: {}, clock: new FakeClock(1_000) };
  const picked = cardWorktree("MOX-1")(store, config, dir, deps);
  expect(picked).toEqual({ ok: true, value: mine });
  store.close();
});
