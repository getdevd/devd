import { afterEach, describe, expect, test } from "bun:test";
import { routingObservation } from "../../helpers/outside-session-routing.ts";
import { removeTempDirs } from "../../helpers/tmp.ts";

afterEach(removeTempDirs);
function evidence(value: unknown) {
  if (process.env.DEVD_ROUTING_EVIDENCE === "1")
    console.log(`ROUTING_EVIDENCE ${JSON.stringify(value)}`);
}
describe("outside-session routing", () => {
  for (const configured of [false, true])
    test(`configured HQ ${configured}: sessionless ledger stays local`, async () => {
      const row = await routingObservation(configured);
      expect(row.hqCallFor_nonnull).toBe(configured);
      expect(row.configured_transport_calls).toEqual(configured ? ["landingCommit"] : []);
      expect(row.configured_transport_result).toEqual(
        configured
          ? {
              ok: true,
              value: {
                pid: 1,
                exitCode: 0,
                signal: null,
                timedOut: false,
                stdout: "fixture response",
                stderr: "",
                truncated: false,
                durationMs: 1,
              },
            }
          : null,
      );
      expect(row.hqCallOf_null).toBe(true);
      expect(row.selected_ledger_transport).toBe("local");
      expect(row.local_read_result).toEqual({ ok: true, value: null });
      expect(row.ledger_transport_calls).toEqual([]);
      evidence(row);
    });
});
