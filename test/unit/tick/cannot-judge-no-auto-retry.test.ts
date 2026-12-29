/**
 * The verifier path of the tick: a CANNOT_JUDGE report is not retried by any timer. Seven days of
 * virtual time and repeated passes start no verifier and write no reopen.
 */
import { expect, test } from "bun:test";
import { CardId } from "../../../src/core/ids.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const DAY = 86_400_000;

test("seven days after a CANNOT_JUDGE report no reopen is written and no verifier starts", async () => {
  const w = world();
  w.engineer();
  w.land(C1);
  await w.run();
  w.store.recordPmvVerdict(
    {
      card_id: CardId.parse("A-1"),
      commit_sha: C1,
      verdict: "CANNOT_JUDGE",
      criteria: JSON.stringify([
        {
          n: 1,
          verdict: "CANNOT_JUDGE",
          evidence: "no rig",
          cause: { kind: "test-environment", resource: "rig-x", project: "p" },
        },
      ]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  for (let day = 0; day < 7; day++) {
    w.clock.advance(DAY);
    await w.run();
    await w.run();
  }
  expect(w.store.eventsOfKind("verify.reopened")).toEqual([]);
  expect(w.live()).toEqual([]);
  expect(w.store.listSessions().filter((s) => s.verifier === true && s.status !== "gone")).toEqual(
    [],
  );
});
