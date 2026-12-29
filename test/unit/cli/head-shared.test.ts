import { describe, expect, test } from "bun:test";
import { hqHead } from "../../../src/cli/tick.ts";
import { ok } from "../../../src/core/result.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const TREE = "c".repeat(40);

/** A git that answers `ls-remote` per branch, a missing tree before the fetch, and records calls. */
function fakeGit() {
  const calls: string[] = [];
  let fetched = false;
  const git: Parameters<typeof hqHead>[0] = async (req) => {
    calls.push(req.args.join(" "));
    const [verb] = req.args;
    if (verb === "ls-remote") {
      const commit = req.args[2]?.endsWith("/a") ? A : B;
      return ok({ exitCode: 0, stdout: `${commit}\t${req.args[2]}\n`, stderr: "" });
    }
    if (verb === "fetch") fetched = true;
    return ok({ exitCode: fetched ? 0 : 1, stdout: fetched ? `${TREE}\n` : "", stderr: "" });
  };
  return { git, calls };
}

describe("the head of a branch is read once per pass", () => {
  test("two deploy rules of one branch share one ls-remote; each branch gets its own head", async () => {
    const { git, calls } = fakeGit();
    const head = hqHead(git);
    const [first, second, other] = await Promise.all([
      head("/r", "a"),
      head("/r", "a"),
      head("/r", "b"),
    ]);
    expect(first?.commit).toBe(A);
    expect(second?.commit).toBe(A);
    expect(other?.commit).toBe(B);
    expect(calls.filter((c) => c.startsWith("ls-remote"))).toEqual([
      "ls-remote origin refs/heads/a",
      "ls-remote origin refs/heads/b",
    ]);
  });

  test("the fetch stays where a rule finds the tree missing", async () => {
    const { git, calls } = fakeGit();
    const head = hqHead(git);
    await head("/r", "a");
    expect(calls.filter((c) => c.startsWith("fetch"))).toEqual(["fetch origin a"]);
    expect(calls.indexOf("fetch origin a")).toBeGreaterThan(
      calls.indexOf("ls-remote origin refs/heads/a"),
    );
  });
});
