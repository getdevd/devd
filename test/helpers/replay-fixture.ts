import { Database } from "bun:sqlite";
import { z } from "zod";
import { FakeClock } from "../../src/core/clock.ts";
import { Store } from "../../src/core/store.ts";

export type FixtureManifest = {
  readonly id: string;
  readonly cls: string;
  readonly landedAt: number;
  /** `false`: the card did not land. Default true. */
  readonly landed?: boolean;
  /** `missing`: the blob row is deleted. `bad`: its bytes no longer match the key. */
  readonly blob?: "ok" | "missing" | "bad";
};

/** The criterion 1 fixture: class a has six manifests, b three, c one. */
export const BASE_FIXTURE: readonly FixtureManifest[] = [
  { id: "a1", cls: "a", landedAt: 600 },
  { id: "a2", cls: "a", landedAt: 500 },
  { id: "a3", cls: "a", landedAt: 400 },
  { id: "a5", cls: "a", landedAt: 300 },
  { id: "a4", cls: "a", landedAt: 300 },
  { id: "a6", cls: "a", landedAt: 100 },
  { id: "b1", cls: "b", landedAt: 300 },
  { id: "b2", cls: "b", landedAt: 200 },
  { id: "b3", cls: "b", landedAt: 100 },
  { id: "c1", cls: "c", landedAt: 50 },
];

/** Writes the manifests, their cards and blobs into the database file at `dbPath`. */
export function seedReplayStore(dbPath: string, manifests: readonly FixtureManifest[]): void {
  const opened = Store.open(dbPath, new FakeClock(1_000));
  if (!opened.ok) throw new Error("cannot open the store");
  const store = opened.value;
  for (const m of manifests) {
    store.recordRunManifest(
      {
        run_id: m.id,
        card_id: `card-${m.id}`,
        card_title: `title ${m.id}`,
        card_description: `description ${m.id}`,
        acceptance_criteria: `criteria ${m.id}`,
        base_sha: "abc",
        model: null,
        effort: null,
        first_message: `first ${m.id}`,
        devd_version: "0.0.0",
        created_at: 1,
      },
      { "engineer.md": `role text of ${m.id}` },
    );
  }
  store.close();
  const raw = new Database(dbPath);
  try {
    for (const m of manifests) {
      raw
        .query(
          `INSERT INTO cards (card_id, repo, card_class, merge_time) VALUES ($id, 'r', $cls, $at)`,
        )
        .run({ id: `card-${m.id}`, cls: m.cls, at: m.landed === false ? null : m.landedAt });
      const key = z
        .strictObject({ sha256: z.string() })
        .parse(
          raw.query("SELECT sha256 FROM run_manifest_blobs WHERE run_id = $id").get({ id: m.id }),
        );
      if (m.blob === "missing") {
        raw.query("DELETE FROM role_blobs WHERE sha256 = $k").run({ k: key.sha256 });
      }
      if (m.blob === "bad") {
        raw
          .query("UPDATE role_blobs SET content = $c WHERE sha256 = $k")
          .run({ c: Buffer.from("tampered"), k: key.sha256 });
      }
    }
  } finally {
    raw.close();
  }
}
