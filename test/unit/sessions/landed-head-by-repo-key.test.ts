import { expect, test } from "bun:test";
import { join } from "node:path";
import { shipRepository } from "../../../src/cli/ship.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { HQ_MACHINE } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import { type DoneDeps, doneCard } from "../../../src/sessions/done.ts";
import { landedHeadsOf } from "../../../src/sessions/relocate.ts";
import * as ship from "../../../src/ship/ship.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";

const CARD = LinearId.parse("C-1");

import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const HQ_PATH = "/hq/web";
const WORKER_PATH = "/worker/web";
const config = (repos: Record<string, { path: string }>): Config => ({
  projects: { p: { repo: "/hq/main", repos } },
});
const ONE = config({ web: { path: HQ_PATH } });
const TWO = config({ web: { path: HQ_PATH }, api: { path: "/hq/api" } });

function rig(cardRepos: string[]) {
  const opened = Store.open(join(tempDir(), "d.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const id = "00000000-0000-4000-8000-0000000000c1";
  insertOpen(store, {
    session_id: id,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "w1",
    runtime: "fake",
    handle: "h",
    cwd: "/w/A-1",
    status: "running",
    started_at: 1,
    repo_key: "web",
  });
  if (cardRepos.length > 0)
    store.setCardRepos(
      "A-1",
      cardRepos.map((k) => ({ repo_key: k, clone_root: `/c/${k}` })),
    );
  const row: SessionRow | null = store.getSession(id);
  if (row === null) throw new Error("row");
  return { store, row };
}

const push = (store: Store, commit: string, extra: Record<string, unknown>) =>
  store.appendEvent("ship.pushed", { card: "A-1", commit, branch: "b", ...extra });
const land = (store: Store) =>
  store.appendEvent("card.landed", { card: "A-1", seq: 1, commit: B, repos: [] });

test("the key matches though the worker path differs from the HQ path", () => {
  const { store, row } = rig(["web"]);
  push(store, A, { repo: WORKER_PATH, repo_key: "web" });
  land(store);
  expect(landedHeadsOf(store, ONE, row)).toEqual([A]);
});

test("no key and one repository on the card matches by the card alone", () => {
  const { store, row } = rig(["web"]);
  push(store, A, { repo: WORKER_PATH });
  land(store);
  expect(landedHeadsOf(store, ONE, row)).toEqual([A]);
});

test("the key of another repository of the card matches none", () => {
  const { store, row } = rig(["web", "api"]);
  push(store, A, { repo: "/worker/api", repo_key: "api" });
  land(store);
  expect(landedHeadsOf(store, TWO, row)).toEqual([]);
});

test("no key, two repositories and another path match none; the same path matches", () => {
  const { store, row } = rig(["web", "api"]);
  push(store, A, { repo: WORKER_PATH });
  land(store);
  expect(landedHeadsOf(store, TWO, row)).toEqual([]);
  push(store, B, { repo: HQ_PATH });
  store.appendEvent("card.landed", { card: "A-1", seq: 2, commit: B, repos: [] });
  expect(landedHeadsOf(store, TWO, row)).toEqual([B]);
});

test("a push newer than the landing matches none", () => {
  const { store, row } = rig(["web"]);
  push(store, A, { repo: WORKER_PATH, repo_key: "web" });
  land(store);
  push(store, B, { repo: WORKER_PATH, repo_key: "web" });
  expect(landedHeadsOf(store, ONE, row)).toEqual([]);
});

test("a ship from a worker config stores the key and the worker path in ship.pushed", async () => {
  const { store } = rig(["web"]);
  const worker = config({ web: { path: WORKER_PATH } });
  const res = shipRepository(worker, "p", "c", store, "A-1", "/w/A-1");
  if (!res.ok) throw new Error(res.error);
  expect(typeof ship.announcePush).toBe("function");
  await ship.announcePush(
    { req: { card: "A-1", cwd: "/w/A-1", ...res.value }, deps: { store } },
    A,
    "main",
  );
  const event = store.eventsOfKind("ship.pushed").at(-1);
  expect(event?.data.repo_key).toBe("web");
  expect(event?.data.repo).toBe(WORKER_PATH);
  expect(event?.data.commit).toBe(A);
});

/** `devd done` of a held card with a fake git: whether the worktree was reset to the landing. */
async function resetsFor(push: Record<string, unknown>, members: string[]): Promise<boolean> {
  const opened = Store.open(join(tempDir(), "d.db"), new FakeClock(5_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const id = "00000000-0000-4000-8000-000000000001";
  const path = "/hq/web/.devd/worktrees/C-1";
  insertOpen(store, {
    session_id: id,
    name: "eng:C-1",
    role: "engineer",
    card_id: "C-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd: path,
    status: "gone",
    started_at: 1_000,
  });
  store.recordWorktree({
    card_id: "C-1",
    machine: HQ_MACHINE,
    path,
    branch: "devd/C-1",
    created_at: 1,
  });
  store.saveCardText({
    card_id: CARD,
    connection: "c",
    title: "t",
    description: "## Goal\n\nx\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: It works.\n",
    saved_at: 1,
  });
  store.upsertCard({
    card_id: CardId.parse("C-1"),
    repo: HQ_PATH,
    card_class: null,
    spawn_time: 1_000,
    merge_time: 2_000,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  store.setCardRepos(
    "C-1",
    members.map((k) => ({ repo_key: k, clone_root: `/c/${k}` })),
  );
  store.appendEvent("ship.pushed", { card: "C-1", commit: A, branch: "devd/C-1", ...push });
  store.recordLandingEvent(CardId.parse("C-1"), "c", B, { repo: HQ_PATH });
  const calls: string[] = [];
  const gitRun: GitRunner = async ({ args }) => {
    calls.push(args[0] ?? "");
    return ok({ exitCode: 0, stdout: args[0] === "rev-parse" ? `${A}\n` : "", stderr: "" });
  };
  const deps: DoneDeps = {
    store,
    runner: new StubRunner(),
    clock: new FakeClock(5_000),
    lockDir: join(tempDir(), "locks"),
    rolesDir: join(tempDir(), "roles"),
    git: gitRun,
  };
  await doneCard({ card: CARD, blocked: null, env: {} }, deps);
  return calls.includes("reset");
}

test("keepAtLanding resets the worktree for a worker path with the right key", async () => {
  expect(await resetsFor({ repo: WORKER_PATH, repo_key: "web" }, ["web"])).toBe(true);
});

test("keepAtLanding resets the worktree for a worker path with no key and one repository", async () => {
  expect(await resetsFor({ repo: WORKER_PATH }, ["web"])).toBe(true);
});

test("keepAtLanding keeps the worktree when the key is of another repository", async () => {
  expect(await resetsFor({ repo: WORKER_PATH, repo_key: "api" }, ["web"])).toBe(false);
});
