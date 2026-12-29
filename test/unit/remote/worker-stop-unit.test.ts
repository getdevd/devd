import { describe, expect, test } from "bun:test";
import { workerClient } from "../../../src/remote/worker.ts";
import { ran, sequencedTransport } from "../../helpers/fake-transport.ts";

const ID = "11111111-1111-4111-8111-111111111111";
const line = (o: object) => `${JSON.stringify(o)}\n`;

function over(stdout: string) {
  const transport = sequencedTransport([ran(0, stdout)]);
  return { client: workerClient(transport), transport };
}

describe("workerClient stopUnit", () => {
  test("sends stop-unit with the session id to that machine only", async () => {
    const { client, transport } = over(line({ result: "stopped", session_id: ID }));
    expect(typeof client.stopUnit).toBe("function");
    await client.stopUnit("w1", ID);
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]?.machine).toBe("w1");
    expect(transport.calls[0]?.argv).toEqual(["devd", "worker", "stop-unit"]);
    expect(transport.calls[0]?.opts.stdin).toBe(JSON.stringify({ session_id: ID }));
  });

  test("parses each of the four replies", async () => {
    expect(typeof over("").client.stopUnit).toBe("function");
    for (const reply of [
      { result: "stopped", session_id: ID },
      { result: "not-running", session_id: ID },
      { result: "still-running", session_id: ID },
      { result: "failed", reason: "boom" },
    ]) {
      const res = await over(line(reply)).client.stopUnit("w1", ID);
      expect<unknown>(res).toEqual({ ok: true, value: reply });
    }
  });

  test("any other result is a bad reply", async () => {
    expect(typeof over("").client.stopUnit).toBe("function");
    for (const reply of [
      { result: "unknown", session_id: ID },
      { result: "already-gone", session_id: ID },
      { result: "ok", session_id: ID },
    ]) {
      const res = await over(line(reply)).client.stopUnit("w1", ID);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.kind).toBe("bad-reply");
    }
  });
});
