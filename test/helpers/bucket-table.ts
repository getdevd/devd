import type { BucketTokens, SessionBuckets } from "../../src/core/store.ts";

/** A full bucket table: `fill` gives the figures of the bucket with that name and position. */
export function bucketTable(fill: (name: string, i: number) => BucketTokens): SessionBuckets {
  return {
    verify: fill("verify", 0),
    review: fill("review", 1),
    ship: fill("ship", 2),
    pmv: fill("pmv", 3),
    "test-run": fill("test-run", 4),
    git: fill("git", 5),
    devd: fill("devd", 6),
    wait: fill("wait", 7),
    other: fill("other", 8),
    file: fill("file", 9),
    "other-tool": fill("other-tool", 10),
    "no-tool": fill("no-tool", 11),
  };
}

/** The figures of an empty bucket. */
export const EMPTY_BUCKET: BucketTokens = {
  turns: 0,
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};
