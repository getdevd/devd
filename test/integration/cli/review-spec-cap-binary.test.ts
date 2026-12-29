import { beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { buildHostBinary, exec, writeStubs } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

let binary = "";

// The gate's deadline for this file runs from the start of the bun process, so the compile
// counts against it when the cache is cold. Worst case: the compile child (killed at 120 s by
// buildHostBinary) plus the one devd child of 5 s = 125 s, below the 130 s manifest budget.
/** The compile, when this file is the first to ask for the binary. */
const COMPILE_MS = 120_000;
/** The one devd child of the test; a refusal returns at once, so a longer wait has hung. */
const CHILD_MS = 5_000;

beforeAll(async () => {
  binary = await buildHostBinary();
}, COMPILE_MS + 2_000);

test(
  "the built devd refuses a capped card, starts no reviewer and stores no row",
  async () => {
    const home = lastingTempDir("devd-spec-cap-", () => {});
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ connections: {}, projects: {} }),
    );
    const dbPath = join(home, ".devd", "devd.db");
    const opened = Store.open(dbPath, new FakeClock(1));
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    for (const round of [1, 2, 3]) {
      store.addSpecReview({
        card_id: "C-1",
        round,
        verdict: "FAIL",
        reply: `VERDICT: FAIL\n- [high] f${round}\n`,
        draft_sha256: `sha${round}`,
        draft: null,
      });
      seedSpecState(store, "C-1", "FAIL");
    }
    const ask = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "owner",
      to: "owner",
      text: "cap",
    });
    store.appendEvent("spec.cap-asked", { card: "C-1", message: ask, after_round: 0 });
    store.close();

    const marks = join(home, "marks");
    mkdirSync(marks);
    const bin = join(home, "bin");
    writeStubs(bin, ["codex", "claude"], marks);
    const draft = join(home, "draft.md");
    writeFileSync(
      draft,
      "# card\n\nA new draft\n\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n",
    );

    const res = await exec({
      cmd: binary,
      args: ["review", "spec", draft, "--card", "C-1"],
      purpose: "test: devd review spec on a capped card",
      timeoutMs: CHILD_MS,
      env: childEnv(home, { PATH: withPath(bin) }),
    });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("refused spec-cap");
    expect(existsSync(join(marks, "codex.ran"))).toBe(false);
    expect(existsSync(join(marks, "claude.ran"))).toBe(false);

    const after = Store.open(dbPath, new FakeClock(1));
    if (!after.ok) throw new Error(after.error.kind);
    try {
      expect(after.value.specReviewsForCard("C-1")).toHaveLength(3);
    } finally {
      after.value.close();
    }
  },
  CHILD_MS + 2_000,
);
