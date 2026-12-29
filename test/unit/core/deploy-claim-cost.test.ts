import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import * as storeModule from "../../../src/core/store.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PlanRow = z.object({ detail: z.string() });
type Fields = { project?: string; commit?: string; attempt?: number };
const PROJECTS = ["a", "b", "c"];
const COMMITS = ["c1", "c2", "c3"];

/** A small seeded generator, so a failing set can be replayed. */
function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return s / 4_294_967_296;
  };
}

/** The rules of the claim written as plain loops. */
function reference(
  launches: Fields[],
  results: Fields[],
  group: string[],
  commit: string,
  attempt: number,
): boolean {
  return launches.some((l) => {
    if (l.project === undefined || !group.includes(l.project)) return false;
    if (l.commit === commit && l.attempt !== undefined && l.attempt >= attempt) return true;
    return !results.some(
      (r) =>
        r.project !== undefined &&
        r.commit !== undefined &&
        r.attempt !== undefined &&
        r.project === l.project &&
        r.commit === l.commit &&
        r.attempt === l.attempt,
    );
  });
}

type Scenario = {
  launches: Fields[];
  results: Fields[];
  group: string[];
  commit: string;
  attempt: number;
};

/** One random set of launches and results, some with a missing project, commit or attempt. */
function scenario(next: () => number): Scenario {
  const pick = (xs: readonly string[]): string => xs[Math.floor(next() * xs.length)] ?? "";
  const fields = (): Fields => {
    const f: Fields = {};
    if (next() > 0.1) f.project = pick(PROJECTS);
    if (next() > 0.15) f.commit = pick(COMMITS);
    if (next() > 0.15) f.attempt = 1 + Math.floor(next() * 3);
    return f;
  };
  const launches = Array.from({ length: Math.floor(next() * 5) }, fields);
  // Most results answer a launch, so both answers of the claim occur.
  const results = launches.filter(() => next() > 0.3).map((l) => ({ ...l }));
  results.push(...Array.from({ length: Math.floor(next() * 3) }, fields));
  return {
    launches,
    results,
    group: PROJECTS.slice(0, 1 + Math.floor(next() * 3)),
    commit: pick(COMMITS),
    attempt: 1 + Math.floor(next() * 3),
  };
}

function openStore(path: string): Store {
  const opened = Store.open(path, new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

describe("the claim of a deploy", () => {
  test("gives the answer of the plain rules", () => {
    const path = join(tempDir(), "devd.db");
    const store = openStore(path);
    const db = new Database(path);
    try {
      const next = rng(7);
      let claims = 0;
      let none = 0;
      for (let round = 0; round < 200; round++) {
        db.run("DELETE FROM events WHERE kind IN ('deploy.launch', 'deploy.result')");
        const s = scenario(next);
        for (const l of s.launches) store.appendEvent("deploy.launch", l);
        for (const r of s.results)
          store.appendEvent("deploy.result", { ...r, exit: 0, output: "" });
        const expected = reference(s.launches, s.results, s.group, s.commit, s.attempt);
        const claim = store.claimDeploy(
          s.group[0] ?? "a",
          s.commit,
          s.attempt,
          undefined,
          undefined,
          s.group,
        );
        expect(claim === null).toBe(expected);
        if (claim === null) none++;
        else claims++;
      }
      expect(claims).toBeGreaterThanOrEqual(20);
      expect(none).toBeGreaterThanOrEqual(20);
    } finally {
      db.close();
      store.close();
    }
  });

  test("has a query plan with no correlated subquery", () => {
    const path = join(tempDir(), "devd.db");
    openStore(path).close();
    const db = new Database(path);
    try {
      const sql = storeModule.DEPLOY_CLAIM_BLOCKED_SQL;
      expect(typeof sql).toBe("string");
      const plan = db
        .query(`EXPLAIN QUERY PLAN ${sql}`)
        .all({ group: JSON.stringify(PROJECTS), commit: "c1", attempt: 1 })
        .map((r) => PlanRow.parse(r).detail)
        .join("\n");
      expect(plan).toContain("SCAN");
      expect(plan).not.toContain("CORRELATED");
    } finally {
      db.close();
    }
  });
});
