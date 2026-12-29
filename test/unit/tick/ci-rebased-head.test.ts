import { expect, test } from "bun:test";
import { join } from "node:path";
import { hqCiResults } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { watchPushed } from "../../../src/ship/ci-failure.ts";
import { newTally, recordErrorOnce, type TickCtx } from "../../../src/tick/pass.ts";
import type { CodeHost, PullRequest } from "../../../src/vcs/code-host.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const REPO = "/srv/example";

function world(prHead: string | null, gone: readonly string[]) {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.appendEvent("ship.pushed", { card: "A-1", commit: A, branch: "devd/A-1", repo: REPO });
  const asked: string[] = [];
  const pr: PullRequest = {
    number: 4,
    url: "u",
    state: "merged",
    headSha: prHead ?? "",
    body: "",
    mergedAt: null,
    mergeCommit: null,
    changedFiles: 1,
    createdAt: 0,
  };
  const host: CodeHost = {
    async checksAt(sha) {
      asked.push(sha);
      if (gone.includes(sha)) return { kind: "unreadable", detail: "422 No commit found" };
      return {
        kind: "read",
        value: [{ source: "check-run", id: 1, name: "ci", state: "success", sha }],
      };
    },
    async findPr() {
      return ok(prHead === null ? null : pr);
    },
    async openPr() {
      throw new Error("unused");
    },
    async prState() {
      throw new Error("unused");
    },
    async branchRules() {
      throw new Error("unused");
    },
    async branchProtection() {
      throw new Error("unused");
    },
    async merge() {
      throw new Error("unused");
    },
  };
  const read = hqCiResults(
    { env: {}, clock, codeHost: () => host },
    { log_path: join(tempDir(), "devd.log") },
  );
  const ctx: Pick<TickCtx, "failed" | "tally" | "store"> = {
    store,
    tally: newTally(),
    failed: false,
  };
  const pass = () =>
    watchPushed(store, {
      repos: [REPO],
      now: clock.now(),
      read,
      onError: (p, cause) => recordErrorOnce(ctx, "p", p.card, "ci", cause),
    });
  return { store, asked, pass };
}

test("a rebased commit that the host no longer holds is read at the PR head, with no error", async () => {
  const w = world(B, [A]);
  await w.pass();
  expect(w.asked).toEqual([B]);
  expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
});

test("a rebased commit that the host still holds is not read: the PR head is", async () => {
  const w = world(B, []);
  await w.pass();
  expect(w.asked).toEqual([B]);
  expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
});

test("a commit that is the PR head is read as before", async () => {
  const w = world(A, []);
  await w.pass();
  expect(w.asked).toEqual([A]);
  expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
});

test("with no commit and no PR, five passes write one error", async () => {
  const w = world(null, [A]);
  for (let i = 0; i < 5; i++) await w.pass();
  expect(w.store.eventsOfKind("tick.error")).toHaveLength(1);
  expect(w.store.eventsOfKind("ship.pushed")).toHaveLength(1);
});
