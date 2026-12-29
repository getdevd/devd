import { describe, expect, test } from "bun:test";
import { ok } from "../../../src/core/result.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import { bucketTable } from "../../helpers/bucket-table.ts";
import { ran, sequencedTransport } from "../../helpers/fake-transport.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";

const ID = "11111111-1111-4111-8111-111111111111";
const REF = { sessionId: ID, name: "n", runtime: "claude", handle: "h" };

const TABLE = bucketTable((_n, i) => ({
  turns: i,
  input_tokens: i * 2,
  cache_read_tokens: i * 3,
  cache_creation_tokens: i * 4,
  output_tokens: i * 5,
}));

const line = (o: object) => `${JSON.stringify(o)}\n`;

function over(stdout: string) {
  const transport = sequencedTransport([ran(0, stdout)]);
  const client = workerClient(transport);
  return { client, transport, runner: runnerFor("a", client, new StubRunner()) };
}

describe("workerClient buckets", () => {
  test("sends devd worker buckets with the session id", async () => {
    const { client, transport } = over(line({ result: "ok", session_id: ID, buckets: TABLE }));
    expect(await client.buckets("a", ID)).toEqual(
      ok({ result: "ok", session_id: ID, buckets: TABLE }),
    );
    expect(transport.calls[0]?.argv).toEqual(["devd", "worker", "buckets"]);
    expect(transport.calls[0]?.opts.stdin).toBe(JSON.stringify({ session_id: ID }));
  });

  test("a reply whose table lacks a bucket name is a bad reply", async () => {
    const { verify: _dropped, ...partial } = TABLE;
    const stdout = line({ result: "ok", session_id: ID, buckets: partial });
    const res = await over(stdout).client.buckets("a", ID);
    expect(!res.ok && res.error.kind).toBe("bad-reply");
    const read = await over(stdout).runner.buckets(REF);
    expect(!read.ok && read.error.kind).toBe("usage-failed");
  });

  test("the remote runner returns the table, and null as a value", async () => {
    const full = await over(line({ result: "ok", session_id: ID, buckets: TABLE })).runner.buckets(
      REF,
    );
    expect(full).toEqual(ok(TABLE));
    const none = await over(line({ result: "ok", session_id: ID, buckets: null })).runner.buckets(
      REF,
    );
    expect(none).toEqual(ok(null));
  });

  test("an unknown or failed answer is a usage-failed error naming the machine", async () => {
    for (const reply of [
      { result: "unknown", session_id: ID },
      { result: "failed", reason: "boom" },
    ]) {
      const res = await over(line(reply)).runner.buckets(REF);
      expect(!res.ok && res.error.kind).toBe("usage-failed");
      expect(!res.ok && res.error.detail).toContain("machine a: ");
    }
  });
});
