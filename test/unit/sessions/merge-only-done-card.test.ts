import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { doneCard } from "../../../src/sessions/done.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const CARD = LinearId.parse("A-1");
const COMMIT = "a".repeat(40);
const HEAD = "b".repeat(40);
const UNIT = "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\n";
const POST_MERGE = `${UNIT}C2 | kind: post-merge | actor: verifier | host: hq | output: /tmp/o | assert: Live.\n`;

function setup(text = UNIT, merged = true) {
  const dir = tempDir("devd-merge-only-done-");
  const opened = Store.open(join(dir, "devd.db"), new FakeClock(5_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new StubRunner();
  const worktree = join(dir, "wt");
  mkdirSync(worktree, { recursive: true });
  const deps = {
    store,
    runner,
    clock: new FakeClock(5_000),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    git: NO_GIT,
    environmentOf: () => ok(undefined),
  };
  insertOpen(store, {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: worktree,
    status: "running",
    started_at: 1_000,
  });
  runner.status_.set(ID, "running");
  store.recordWorktree({
    card_id: "A-1",
    machine: "hq",
    path: worktree,
    branch: "card/A-1",
    created_at: 1,
  });
  store.saveCardText({
    card_id: CARD,
    connection: "c",
    title: "T",
    description: text,
    saved_at: 1,
  });
  store.upsertCard({
    card_id: CardId.parse("A-1"),
    repo: "r",
    card_class: null,
    spawn_time: 1_000,
    merge_time: 2_000,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  if (merged) {
    store.appendEvent("ship.checks-read", {
      card: "A-1",
      head: HEAD,
      rule: "all-runs",
      outcome: "merge",
      results: [],
    });
    store.appendEvent("ship.merged", {
      card: "A-1",
      head: HEAD,
      merge_commit: COMMIT,
      no_environment: true,
    });
  }
  store.appendEvent("card.landed", { card: "A-1", connection: "c" });
  store.recordLanding(CardId.parse("A-1"), COMMIT);
  const dones = () => store.eventsOfKind("card.done").filter((e) => e.data.card === "A-1");
  return { store, deps, dones, runner };
}

describe("devd done on a merge-only landing", () => {
  test("appends card.done and ends the Engineer with no verdict", async () => {
    const t = setup();
    expect(t.store.getPmvVerdict("A-1", COMMIT)).toBeNull();
    const res = await doneCard({ card: CARD, blocked: null, env: {} }, t.deps);
    // The fixture's folder is no linked worktree, so its removal fails after the done is recorded.
    expect(res).toMatchObject({ ok: false, error: { kind: "worktree" } });
    expect(t.dones()).toHaveLength(1);
    expect(t.store.getSession(ID)).toMatchObject({ status: "gone", exit_reason: "done" });
  });

  test("a repo that has an environment now holds the card as before", async () => {
    const t = setup();
    const res = await doneCard(
      { card: CARD, blocked: null, env: {} },
      { ...t.deps, environmentOf: () => ok({ name: "web", base_url: "http://127.0.0.1:9" }) },
    );
    expect(res.ok).toBe(true);
    expect(t.dones()).toEqual([]);
  });

  test("a landing with no merge evidence is held as before", async () => {
    const t = setup(UNIT, false);
    const res = await doneCard({ card: CARD, blocked: null, env: {} }, t.deps);
    expect(res.ok).toBe(true);
    expect(t.dones()).toEqual([]);
  });

  test("a card with a post-merge criterion and no verdict is held as before", async () => {
    const t = setup(POST_MERGE);
    const res = await doneCard({ card: CARD, blocked: null, env: {} }, t.deps);
    expect(res.ok).toBe(true);
    expect(t.dones()).toEqual([]);
  });
});
