import { describe, expect, test } from "bun:test";
import { ok } from "../../../src/core/result.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { branchHeadCall } from "../../../src/remote/worker.ts";

const SHA = "c".repeat(40);

function transport(exitCode: number, stdout: string, stderr = "") {
  const seen: (readonly string[])[] = [];
  const t: Transport = {
    exec: async (_machine, argv) => {
      seen.push(argv);
      return ok({
        pid: 1,
        exitCode,
        signal: null,
        timedOut: false,
        stdout,
        stderr,
        truncated: false,
        durationMs: 1,
      });
    },
  };
  return { t, seen };
}

describe("branchHeadCall", () => {
  test("reads the head of a local branch with a read-only git command", async () => {
    const { t, seen } = transport(0, `${SHA}\n`);
    const res = await branchHeadCall(t, "w1", "/wt", "devd/A-1");
    expect(res).toEqual(ok(SHA));
    expect(seen[0]).toEqual([
      "git",
      "-C",
      "/wt",
      "rev-parse",
      "--verify",
      "--quiet",
      "refs/heads/devd/A-1^{commit}",
    ]);
  });

  test("an absent branch is null", async () => {
    const { t } = transport(1, "");
    expect(await branchHeadCall(t, "w1", "/wt", "b")).toEqual(ok(null));
  });

  test("any other exit is an error", async () => {
    const { t } = transport(128, "", "fatal: not a git repository");
    const res = await branchHeadCall(t, "w1", "/wt", "b");
    expect(res.ok).toBe(false);
  });
});
