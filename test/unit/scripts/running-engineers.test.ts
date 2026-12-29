import { describe, expect, test } from "bun:test";

const loaded = await import("../../helpers/running-engineers.ts").catch(() => undefined);
const runningEngineers = (rows: { session_id: string; status: string; handle: string }[]) => {
  expect(typeof loaded?.runningEngineers).toBe("function");
  return loaded?.runningEngineers(rows) ?? [];
};

describe("runningEngineers", () => {
  test("leaves out the reserved row of a start in progress", () => {
    const rows = [
      { session_id: "a", status: "running", handle: "devd-a" },
      { session_id: "reserved", status: "running", handle: "pending" },
      { session_id: "gone", status: "gone", handle: "devd-g" },
    ];
    expect(runningEngineers(rows).map((r) => r.session_id)).toEqual(["a"]);
  });

  test("keeps the started rows in order", () => {
    const rows = [
      { session_id: "a", status: "running", handle: "devd-a" },
      { session_id: "b", status: "running", handle: "devd-b" },
    ];
    expect(runningEngineers(rows).map((r) => r.session_id)).toEqual(["a", "b"]);
  });
});
