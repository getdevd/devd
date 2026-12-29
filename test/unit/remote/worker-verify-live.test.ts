import { describe, expect, test } from "bun:test";
import { ok } from "../../../src/core/result.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { workerClient } from "../../../src/remote/worker.ts";

function transport(exitCode: number, stdout: string) {
  const seen: { argv: readonly string[]; stdin: string | undefined }[] = [];
  const t: Transport = {
    exec: async (_machine, argv, opts) => {
      seen.push({ argv, stdin: opts.stdin });
      return ok({
        pid: 1,
        exitCode,
        signal: null,
        timedOut: false,
        stdout,
        stderr: "",
        truncated: false,
        durationMs: 1,
      });
    },
  };
  return { t, seen };
}

describe("workerClient verifyLive", () => {
  test("asks the verify-live verb with the card and reads a running verify", async () => {
    const { t, seen } = transport(0, '{"result":"live","running":true}\n');
    const res = await workerClient(t).verifyLive?.("example-vm-2", "A-1");
    expect(res).toEqual(ok({ result: "live", running: true }));
    expect(seen[0]?.argv).toEqual(["devd", "worker", "verify-live"]);
    expect(JSON.parse(seen[0]?.stdin ?? "{}")).toEqual({ card: "A-1" });
  });

  test("reads no verify, and reports a reply it cannot read as an error", async () => {
    const none = transport(0, '{"result":"live","running":false}');
    expect(await workerClient(none.t).verifyLive?.("w", "A-1")).toEqual(
      ok({ result: "live", running: false }),
    );
    const bad = transport(0, "not json");
    expect((await workerClient(bad.t).verifyLive?.("w", "A-1"))?.ok).toBe(false);
  });
});
