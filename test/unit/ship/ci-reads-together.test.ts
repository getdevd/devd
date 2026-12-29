/** One pass reads the CI results of its commits in groups, not one after another. */

import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REPO = "/srv/example";
const sha = (n: number) => n.toString(16).padStart(40, "0");

test("reads overlap up to the group size, and a failed read does not stop the rest", async () => {
  const mod = await import("../../../src/ship/ci-failure.ts").catch(() => null);
  expect(mod?.CI_READS_TOGETHER).toBeDefined();
  if (mod === null) throw new Error("the ci-failure module is missing");
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (let i = 1; i <= 10; i++) {
    store.appendEvent("ship.pushed", { card: `A-${i}`, commit: sha(i), branch: "m", repo: REPO });
    clock.advance(1);
  }
  let running = 0;
  let peak = 0;
  // A read waits until a whole group is in flight: one after another, the first never returns.
  let release: () => void = () => {};
  const together = new Promise<void>((resolve) => {
    release = resolve;
  });
  const errors: string[] = [];
  await mod.watchPushed(store, {
    repos: [REPO],
    now: clock.now(),
    read: async (_repo, commit) => {
      running++;
      peak = Math.max(peak, running);
      if (running === mod.CI_READS_TOGETHER) release();
      await together;
      running--;
      if (commit === sha(3)) throw new Error("read failed");
      return [{ source: "check-run", id: 1, name: "ci", state: "success", sha: commit }];
    },
    onError: (pushed) => errors.push(pushed.commit),
  });
  expect(peak).toBe(mod.CI_READS_TOGETHER);
  expect(errors).toEqual([sha(3)]);
  for (let i = 1; i <= 10; i++) expect(store.ciRead(REPO, sha(i))?.done).toBe(i !== 3);
});
