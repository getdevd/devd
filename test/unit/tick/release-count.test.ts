import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REPO = "/r/devd";

type Count = typeof import("../../../src/tick/release-count.ts");

async function load(): Promise<Count> {
  const mod = await import("../../../src/tick/release-count.ts").catch(() => null);
  expect(mod?.tellReleaseCount).toBeDefined();
  if (mod === null) throw new Error("release-count.ts did not load");
  return mod;
}

async function world() {
  const { tellReleaseCount } = await load();
  const path = join(tempDir(), "devd.db");
  const open = () => {
    const s = Store.open(path, new FakeClock(1_000));
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const store = open();
  const told: string[][] = [];
  const ctxOf = (s: Store) => ({
    config: { projects: { p: { repo: REPO } } },
    store: s,
    tell: async (argv: readonly string[]) => {
      told.push([...argv]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  let at = 100;
  const card = (n: number, title: string, repo = REPO) => {
    const id = `MOX-${n}`;
    store.upsertCard({
      card_id: CardId.parse(id),
      repo,
      card_class: null,
      spawn_time: null,
      merge_time: at++,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title,
      description: "",
      saved_at: 1,
    });
  };
  return {
    store,
    open,
    told,
    card,
    pass: () => tellReleaseCount(ctxOf(store), "p"),
    freshPass: () => tellReleaseCount(ctxOf(open()), "p"),
  };
}

describe("release count notice", () => {
  test("three cards after a release card send one tell to the EM with the count", async () => {
    const w = await world();
    w.card(1, "Release 0.1.0");
    for (const n of [2, 3, 4]) w.card(n, "Fix a bug");
    await w.pass();
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.[1]).toBe("em");
    expect(w.told[0]?.[2]).toContain("3 cards");
  });

  test("two cards after a release card send no tell", async () => {
    const w = await world();
    w.card(1, "Release 0.1.0");
    for (const n of [2, 3]) w.card(n, "Fix a bug");
    await w.pass();
    expect(w.told).toHaveLength(0);
  });

  test("a later pass with a fresh context over the same store sends no second tell", async () => {
    const w = await world();
    w.card(1, "Release 0.1.0");
    for (const n of [2, 3, 4]) w.card(n, "Fix a bug");
    await w.pass();
    await w.freshPass();
    expect(w.told).toHaveLength(1);
  });

  test("a card of another repo that landed in this repo too counts", async () => {
    const w = await world();
    w.card(1, "Release 0.9.0");
    for (const n of [2, 3]) w.card(n, "Fix a thing");
    w.card(4, "Fix a thing", "/r/other");
    await w.pass();
    expect(w.told).toHaveLength(0);
    const sha = "a".repeat(40);
    w.store.recordRepoLanding({
      card_id: "MOX-4",
      repo_key: "devd",
      repo: REPO,
      commit_sha: sha,
      base_commit: "b".repeat(40),
      head_tree: sha,
      changed_files: 1,
      merged_at: null,
    });
    await w.pass();
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.[2]).toContain("3 cards");
  });

  test("a card that shipped nothing in a repo has no part there", async () => {
    const { landedIn } = await load();
    const w = await world();
    w.card(1, "Fix a thing", "/r/other");
    const row = (repo_key: string, repo: string, commit: string, base: string) =>
      w.store.recordRepoLanding({
        card_id: "MOX-1",
        repo_key,
        repo,
        commit_sha: commit,
        base_commit: base,
        head_tree: commit,
        changed_files: commit === base ? 0 : 1,
        merged_at: 5,
      });
    row("devd", REPO, "c".repeat(40), "c".repeat(40));
    row("other", "/r/other", "d".repeat(40), "e".repeat(40));
    const card = { card_id: "MOX-1", repo: "/r/other" };
    expect(landedIn({ store: w.store }, card, REPO)).toBeUndefined();
    expect(landedIn({ store: w.store }, card, "/r/other")).toBe("d".repeat(40));
  });

  test("with no merged release card nothing is counted or told", async () => {
    const w = await world();
    for (const n of [1, 2, 3, 4, 5]) w.card(n, "Fix a bug");
    await w.pass();
    expect(w.told).toHaveLength(0);
  });

  test("release cards and cards older than the newest release card never count", async () => {
    const w = await world();
    for (const n of [1, 2, 3]) w.card(n, "Fix a bug");
    w.card(4, "Release 0.1.0");
    w.card(5, "Fix a bug");
    w.card(6, "Release 0.2.0");
    w.card(7, "Fix a bug");
    w.card(8, "Fix a bug");
    await w.pass();
    expect(w.told).toHaveLength(0);
    w.card(9, "Fix a bug");
    await w.pass();
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.[2]).toContain("3 cards");
  });

  test("the event survives a closed and reopened file-backed store", async () => {
    const w = await world();
    w.card(1, "Release 0.1.0");
    for (const n of [2, 3, 4]) w.card(n, "Fix a bug");
    await w.pass();
    expect(w.store.eventsOfKind("release.count-told")).toHaveLength(1);
    w.store.close();
    const again = w.open();
    expect(again.eventsOfKind("release.count-told")).toHaveLength(1);
    expect(again.listCards().filter((r) => r.merge_time !== null)).toHaveLength(4);
    await w.freshPass();
    expect(w.told).toHaveLength(1);
  });
});
