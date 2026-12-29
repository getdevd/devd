import { expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { raceWorkers } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WORKER = join(import.meta.dir, "review-cap-race.worker.ts");
const Raise = z.strictObject({ applied: z.number(), cap: z.number() });

test("two processes raising the fix cap at 28 end at 30, never 31 or 33", async () => {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(5));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.raiseReviewCap("A-1");
  for (let i = 0; i < 6; i++) opened.value.addReviewCap("A-1", "fix");
  expect(opened.value.reviewBudget("A-1")).toMatchObject({ cap_raised_at: 5, cap_extra: 18 });
  opened.value.close();

  const outs = await raceWorkers(
    WORKER,
    [
      [path, "A-1"],
      [path, "A-1"],
    ],
    join(tempDir(), "barrier"),
    undefined,
    5_000,
  );
  expect(outs.map((o) => o.exitCode)).toEqual([0, 0]);
  const results = outs.map((o) => Raise.parse(JSON.parse(o.stdout.trim())));
  expect(results.map((r) => r.applied).sort()).toEqual([0, 2]);
  expect(results.map((r) => r.cap)).toEqual([30, 30]);

  const check = Store.open(path, new FakeClock(9));
  if (!check.ok) throw new Error(check.error.kind);
  expect(check.value.reviewBudget("A-1")).toMatchObject({ cap_raised_at: 5, cap_extra: 20 });
  check.value.close();
}, 15_000);
