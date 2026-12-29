import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { watched } from "../../../src/cli/worker.ts";
import { err } from "../../../src/core/result.ts";
import type { SessionError, SessionRunner } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";

function recording(): { runner: SessionRunner; seen: object[] } {
  const seen: object[] = [];
  const runner = Object.assign(new StubRunner(), {
    async once(req: object) {
      seen.push(req);
      return err<SessionError>({ kind: "once-failed", detail: "recorded" });
    },
  });
  return { runner, seen };
}

// hygiene-allow real-deadline: the stub records this limit; nothing waits on it.
const REQ = { prompt: "p", schema: z.object({}), cwd: "/w", timeoutMs: 1000 };

describe("worker wrapper once", () => {
  test("a request with a model reaches the runner with the model unchanged", async () => {
    const inner = recording();
    await watched(inner.runner).runner.once({ ...REQ, model: "m-x" });
    expect(inner.seen).toEqual([{ ...REQ, model: "m-x" }]);
  });

  test("a request with env reaches the runner with the env", async () => {
    const inner = recording();
    await watched(inner.runner).runner.once({ ...REQ, env: { DEVD_READ_ONLY: "1" } });
    expect(inner.seen).toEqual([{ ...REQ, env: { DEVD_READ_ONLY: "1" } }]);
  });

  test("a request without a model reaches the runner with no model field", async () => {
    const inner = recording();
    await watched(inner.runner).runner.once(REQ);
    expect(inner.seen).toHaveLength(1);
    expect("model" in (inner.seen[0] ?? {})).toBe(false);
  });
});

describe("remote runner once", () => {
  test("is still once-failed with a model set", async () => {
    const { runnerFor } = await import("../../../src/sessions/remote-runner.ts");
    const { workerClient } = await import("../../../src/remote/worker.ts");
    const { sequencedTransport } = await import("../../helpers/fake-transport.ts");
    const runner = runnerFor("a", workerClient(sequencedTransport([])), new StubRunner());
    const res = await runner.once({ ...REQ, model: "m-x" });
    expect(!res.ok && res.error.kind).toBe("once-failed");
  });
});
