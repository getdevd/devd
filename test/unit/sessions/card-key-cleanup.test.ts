import { expect, test } from "bun:test";
import { join } from "node:path";
import type { Clock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { pruneSessions } from "../../../src/sessions/prune.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 86_400_000;
const NOW = 100 * DAY;
const OLD = NOW - 30 * DAY;
const A = "lower-workspace_AGX-4";
const B = "acme-ai_AGX-4";

const clock: Clock = { now: () => NOW, sleep: async () => {}, timer: () => () => {} };
const clean: GitRunner = async () => ok({ exitCode: 0, stdout: "", stderr: "" });

function store(): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

let n = 0;
function add(s: Store, card: string, startedAt: number): string {
  const row: NewSession = {
    session_id: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: `/w/${card}`,
    status: "gone",
    started_at: startedAt,
  };
  s.insertSession(row);
  return row.session_id;
}

test("the prune keeps the only session of a card whose bare id matches an older group", async () => {
  const s = store();
  try {
    const oldA = add(s, A, OLD);
    const newA = add(s, A, OLD + DAY);
    const onlyB = add(s, B, OLD - DAY);
    const got = await pruneSessions(s, clock, clean);
    expect(got.ids).toContain(oldA);
    expect(got.ids).not.toContain(newA);
    expect(got.ids).not.toContain(onlyB);
  } finally {
    s.close();
  }
});

test("the worktree row of one card is removed without the row of the other", () => {
  const s = store();
  try {
    s.recordWorktree({ card_id: A, machine: "hq", path: "/r/a", branch: A, created_at: 1 });
    s.recordWorktree({ card_id: B, machine: "hq", path: "/r/b", branch: B, created_at: 1 });
    s.deleteWorktree(A, "hq");
    expect(s.listWorktrees().map((r) => r.card_id)).toEqual([B]);
  } finally {
    s.close();
  }
});
