/**
 * `fetchedReviewHead` reads the commit of its own fetch: a second call that fetches another
 * commit between the fetch and the read of the first call does not change what the first returns.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { type RunDeps, type RunRequest, run } from "../../../src/core/run.ts";
import { fetchedReviewHead } from "../../../src/gates/review/checkout.ts";
import { boundedGitIn } from "../../helpers/bounded-git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CLOCK = new FakeClock(1_000);
const REAL: RunDeps = { clock: CLOCK, logger: new MemoryLogger(CLOCK) };

describe("fetchedReviewHead reads its own fetch", () => {
  test("a competing whole call between the fetch and the read changes nothing", async () => {
    const root = tempDir();
    const origin = join(root, "origin.git");
    const work = join(root, "work");
    const clone = join(root, "clone");
    await boundedGitIn(root, "init", "-q", "--bare", "-b", "main", origin);
    await boundedGitIn(root, "clone", "-q", origin, work);
    await boundedGitIn(work, "checkout", "-q", "-b", "main");
    await boundedGitIn(work, "commit", "-q", "--allow-empty", "-m", "a");
    await boundedGitIn(work, "push", "-q", "origin", "main");
    const a = await boundedGitIn(work, "rev-parse", "HEAD");
    await boundedGitIn(root, "clone", "-q", origin, clone);
    await boundedGitIn(work, "commit", "-q", "--allow-empty", "-m", "b");
    const b = await boundedGitIn(work, "rev-parse", "HEAD");

    let competing: Promise<unknown> | undefined;
    let fired = false;
    let second: unknown;
    const base = REAL;
    const real = (req: RunRequest) => run({ ...req, timeoutMs: req.timeoutMs }, base);
    const wrapped: RunDeps = {
      ...base,
      runOverride: async (req) => {
        const res = await real(req);
        if (!fired && req.purpose === "review: fetch origin") {
          fired = true;
          // Origin gets commit B now, and a whole second call fetches it.
          await boundedGitIn(work, "push", "-q", "origin", "main");
          competing = fetchedReviewHead(clone, base).then((r) => {
            second = r;
          });
          await competing;
        }
        return res;
      },
    };
    const first = await fetchedReviewHead(clone, wrapped);
    expect(first).toEqual({ ok: true, value: a });
    expect(second).toEqual({ ok: true, value: b });
    expect(await boundedGitIn(clone, "for-each-ref", "refs/devd-review")).toBe("");
  });
});
