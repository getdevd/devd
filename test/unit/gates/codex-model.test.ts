import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
// A namespace import loads on a commit without codexReviewerWith, so the test fails by assertion there.
import * as codex from "../../../src/gates/review/codex.ts";

const HEAD = ["exec", "--json", "-s", "read-only", "--ephemeral", "--skip-git-repo-check", "-C"];

/** Reviews once through a fake process runner; returns the request it saw and the reviewer. */
async function callWith(model: string) {
  const seen: RunRequest[] = [];
  const clock = new FakeClock();
  expect(codex.codexReviewerWith).toBeDefined();
  const reviewer = codex.codexReviewerWith(async (req) => {
    seen.push(req);
    return ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      truncated: false,
      durationMs: 0,
    });
  })({ clock, logger: new MemoryLogger(clock), model, tool: "codex" });
  await reviewer.review("the prompt");
  const [req] = seen;
  if (req === undefined || seen.length !== 1) throw new Error("expected one process start");
  return { req, reviewer };
}

describe("the production reviewer passes its model setting to codex", () => {
  test("a name goes as -m before the final -, the other arguments unchanged", async () => {
    const { req, reviewer } = await callWith("other-model");
    expect(reviewer.model).toBe("other-model");
    expect(req.cmd).toBe("codex");
    expect(req.args).toEqual([...HEAD, req.cwd ?? "", "-m", "other-model", "-"]);
    expect(req.stdin).toBe("the prompt");
  });

  test("latest passes no -m at all", async () => {
    const { req, reviewer } = await callWith("latest");
    expect(reviewer.model).toBe("latest");
    expect(req.args).toEqual([...HEAD, req.cwd ?? "", "-"]);
  });
});
