import { describe, expect, test } from "bun:test";
import { hqDescends } from "../../../src/cli/tick.ts";
import { ok } from "../../../src/core/result.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";

describe("hqDescends", () => {
  test("null for a commit that is not in the repo after the fetch; true and false otherwise", async () => {
    // A model of a repo: `have` holds the known commits; a is the parent of b, c is apart.
    const have = new Set(["a", "b", "c"]);
    const calls: string[] = [];
    const git: GitRunner = async (req) => {
      const [cmd, ...rest] = req.args;
      calls.push(req.args.join(" "));
      const done = (exitCode: number) => ok({ exitCode, stdout: "", stderr: "" });
      if (cmd === "fetch") return done(0);
      if (cmd === "rev-parse")
        return done(have.has(String(rest.at(-1)).replace("^{commit}", "")) ? 0 : 1);
      const [commit, deployed] = rest.slice(-2);
      if (commit === deployed || (commit === "a" && deployed === "b")) return done(0);
      return done(1);
    };
    const d = hqDescends(git);
    expect(await d("/r", "gone", "b")).toBeNull();
    expect(calls.filter((c) => c === "fetch origin")).toHaveLength(1);
    expect(calls.some((c) => c.startsWith("merge-base"))).toBe(false);
    expect(await d("/r", "a", "b")).toBe(true);
    expect(await d("/r", "c", "b")).toBe(false);
  });

  test("the error of an exit 128 names the repo, both commits, the code and the first stderr line", async () => {
    const git: GitRunner = async (req) => {
      const mergeBase = req.args[0] === "merge-base";
      return ok({
        exitCode: mergeBase ? 128 : 0,
        stdout: "",
        stderr: mergeBase ? "fatal: bad object\nsecond line" : "",
      });
    };
    let message = "";
    try {
      await hqDescends(git)("/r/x", "c0ffee", "deadbe");
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    for (const part of ["/r/x", "c0ffee", "deadbe", "128", "fatal: bad object"])
      expect(message).toContain(part);
    expect(message).not.toContain("second line");
  });
});
