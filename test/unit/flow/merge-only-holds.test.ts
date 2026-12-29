import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { mergeOnlyHolds } from "../../../src/flow/acceptance.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = "A-1";
const MERGE = "a".repeat(40);
const HEAD = "b".repeat(40);
const UNIT = "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\n";
const POST_MERGE = `${UNIT}C2 | kind: post-merge | actor: verifier | host: hq | output: /tmp/o | assert: Live.\n`;

type Setup = {
  text?: string | null;
  merged?: Record<string, unknown> | null;
  read?: Record<string, unknown> | null;
};

function world() {
  const clock = new FakeClock(1000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const landed = () => store.appendEvent("card.landed", { card: CARD, connection: "c" });
  /** One ship pass: the checks read, the merge, then the landing. */
  const ship = (s: Setup = {}) => {
    if (s.text !== null)
      store.saveCardText({
        card_id: CARD,
        connection: "c",
        title: "T",
        description: s.text ?? UNIT,
        saved_at: 1,
      });
    if (s.read !== null)
      store.appendEvent("ship.checks-read", {
        card: CARD,
        head: HEAD,
        rule: "all-runs",
        outcome: "merge",
        results: [],
        ...s.read,
      });
    if (s.merged !== null)
      store.appendEvent("ship.merged", {
        card: CARD,
        head: HEAD,
        merge_commit: MERGE,
        no_environment: true,
        ...s.merged,
      });
    store.recordLanding(CardId.parse(CARD), MERGE);
    landed();
  };
  const holds = (noEnvironmentNow = true) => mergeOnlyHolds(store, CARD, { noEnvironmentNow });
  return { store, ship, holds, landed };
}

describe("mergeOnlyHolds", () => {
  test("holds for a landing with the merge and a green read of its head", () => {
    const w = world();
    w.ship();
    expect(w.holds()).toBe(true);
  });

  test("is false when a verifier criterion exists", () => {
    const w = world();
    w.ship({ text: POST_MERGE });
    expect(w.holds()).toBe(false);
  });

  test("is false when the stored criteria cannot be read", () => {
    const w = world();
    w.ship({ text: null });
    expect(w.holds()).toBe(false);
    const bad = world();
    bad.ship({ text: "## Acceptance criteria\n\nnot a criterion\n" });
    expect(bad.holds()).toBe(false);
  });

  test("is false when the merge commit is not the landing commit", () => {
    const w = world();
    w.ship({ merged: { merge_commit: "c".repeat(40) } });
    expect(w.holds()).toBe(false);
  });

  test("is false when the merge saw an environment", () => {
    const w = world();
    w.ship({ merged: { no_environment: false } });
    expect(w.holds()).toBe(false);
  });

  test("is false when the only checks read refused", () => {
    const w = world();
    w.ship({ read: { outcome: "refused" } });
    expect(w.holds()).toBe(false);
  });

  test("is false when the checks were read at another head", () => {
    const w = world();
    w.ship({ read: { head: "d".repeat(40) } });
    expect(w.holds()).toBe(false);
  });

  test("is false with no ship.merged event", () => {
    const w = world();
    w.ship({ merged: null });
    expect(w.holds()).toBe(false);
  });

  test("is false for a card with two repo landings", () => {
    const w = world();
    w.ship();
    for (const [at, key] of ["one", "two"].entries())
      w.store.recordRepoLanding({
        card_id: CARD,
        repo_key: key,
        repo: `/r/${key}`,
        commit_sha: MERGE,
        base_commit: HEAD,
        head_tree: HEAD,
        changed_files: at,
        merged_at: at,
      });
    expect(w.holds()).toBe(false);
  });

  test("is false when the environment read now shows an environment", () => {
    const w = world();
    w.ship();
    expect(w.holds(false)).toBe(false);
  });

  test("a later read of the same head does not hide the read inside the landing", () => {
    const w = world();
    w.ship();
    w.store.appendEvent("ship.checks-read", {
      card: CARD,
      head: HEAD,
      rule: "all-runs",
      outcome: "merge",
      results: [],
    });
    expect(w.holds()).toBe(true);
  });

  test("a later landing of the same commit does not reuse the earlier evidence", () => {
    const w = world();
    w.ship();
    expect(w.holds()).toBe(true);
    w.landed();
    expect(w.holds()).toBe(false);
  });
});
