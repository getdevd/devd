import { expect, test } from "bun:test";
import { join } from "node:path";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { raceWorkers, realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WORKERS = 4;
/** Each worker has this deadline; the race waits for all of them at once. */
const RACE_DEADLINE_MS = 30_000;
const WORKER = join(import.meta.dir, "dead-row-release.worker.ts");

test("real processes that release one dead row at once append one event", async () => {
  const dir = tempDir("dead-row-release-");
  const path = join(dir, "devd.db");
  const opened = Store.open(path, realClock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  // A base without the release fails here by assertion, not by a crashed worker.
  expect(typeof store.releaseVerifyOpen).toBe("function");
  try {
    const card = CardId.parse("A-1");
    const { admitted } = store.admitVerify(card, 111);
    expect(admitted).not.toBeNull();
    const args = Array.from({ length: WORKERS }, () => [path, card, String(admitted)]);
    const results = await raceWorkers(
      WORKER,
      args,
      join(dir, "barrier"),
      async () => {},
      RACE_DEADLINE_MS,
    );
    expect(results.map((r) => r.stdout.trim()).sort()).toEqual(["false", "false", "false", "true"]);
    const released = store.eventsOfKind("verify.released");
    expect(released.length).toBe(1);
    expect(JSON.stringify(released[0])).toContain("process gone");
  } finally {
    store.close();
  }
}, 40_000);
