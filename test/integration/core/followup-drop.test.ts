import { expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { MAX_WORKERS, raceWorkers } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WORKER = join(import.meta.dir, "followup-drop.worker.ts");

test("processes dropping one open follow-up at once: exactly one succeeds", async () => {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(5));
  if (!opened.ok) throw new Error(opened.error.kind);
  const id = opened.value.addFollowup("one", "A-1", "x");
  opened.value.close();

  const outs = await raceWorkers(
    WORKER,
    Array.from({ length: MAX_WORKERS }, () => [path, String(id)]),
    join(tempDir(), "barrier"),
  );
  expect(outs.map((o) => o.exitCode)).toEqual(Array.from({ length: MAX_WORKERS }, () => 0));
  const kinds = outs.map(
    (o) => z.object({ kind: z.string() }).parse(JSON.parse(o.stdout.trim())).kind,
  );
  expect(kinds.filter((k) => k === "dropped")).toHaveLength(1);
  expect(kinds.filter((k) => k === "not-open")).toHaveLength(MAX_WORKERS - 1);

  const check = Store.open(path, new FakeClock(9));
  if (!check.ok) throw new Error(check.error.kind);
  const [row] = check.value.listFollowups({ connection: "one" });
  check.value.close();
  expect(row?.status).toBe("dropped");
  expect(row?.drop_reason).toMatch(/^worker \d$/);
}, 60_000);
