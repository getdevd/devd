/**
 * A row that ended as done can leave its unit running. The machine's status and stop calls
 * look at that unit, and two stop calls at once make one stop.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { EXIT_OK } from "../../../src/cli/deps.ts";
import { A, setup } from "../../helpers/worker-setup.ts";

// Each worker start makes git children, each killed at its 60 s deadline.
setDefaultTimeout(4 * 12 * 60_000 + 30_000);

const verb = (s: Awaited<ReturnType<typeof setup>>, name: string) =>
  s.cli(["worker", name], JSON.stringify({ session_id: A }));

/** A started session whose row HQ's done has ended while its unit still runs. */
async function leftRunning() {
  const s = await setup();
  const started = await s.start({ attempt: A, card: "A-1" });
  expect(started.code).toBe(EXIT_OK);
  s.inStore((st) => st.recordSessionExit(A, "done"));
  return s;
}

describe("a gone row that ended as done and still runs", () => {
  test("its status reads the unit instead of answering from the row", async () => {
    const s = await leftRunning();
    const res = await verb(s, "status");
    expect(res.code).toBe(EXIT_OK);
    expect(JSON.parse(res.out).result).toBe("running");
  });

  test("a stop ends the unit and says stopped, and a second stop finds it gone", async () => {
    const s = await leftRunning();
    const first = await verb(s, "stop");
    expect(JSON.parse(first.out).result).toBe("stopped");
    expect(s.fake.stops).toEqual([A]);
    const second = await verb(s, "stop");
    expect(JSON.parse(second.out).result).toBe("already-gone");
    expect(s.fake.stops).toEqual([A]);
  });

  test("two stops at once make one stop call", async () => {
    const s = await leftRunning();
    const [one, two] = await Promise.all([verb(s, "stop"), verb(s, "stop")]);
    const results = [JSON.parse(one.out).result, JSON.parse(two.out).result].sort();
    expect(results).toEqual(["already-gone", "stopped"]);
    expect(s.fake.stops).toEqual([A]);
  });

  test("a row that ended for another reason is answered from the row, with no runner call", async () => {
    const s = await setup();
    await s.start({ attempt: A, card: "A-1" });
    s.inStore((st) => st.recordSessionExit(A, "stop"));
    const status = await verb(s, "status");
    expect(JSON.parse(status.out).result).toBe("stopped");
    const stop = await verb(s, "stop");
    expect(JSON.parse(stop.out).result).toBe("already-gone");
    expect(s.fake.stops).toEqual([]);
  });
});
