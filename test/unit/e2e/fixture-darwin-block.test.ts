import { describe, expect, test } from "bun:test";
import { type FixtureManifest, prepare, type Run } from "../../../scripts/e2e/fixture.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SHA = "a".repeat(40);
const manifest: FixtureManifest = {
  repo: "x/y",
  tag: "t",
  sha: SHA,
  install: ["true"],
  test: ["sh", "-c", "ip link set lo up && exec true"],
  limit_s: 10,
};

function fake(haveSandbox: boolean) {
  const calls: string[][] = [];
  const run: Run = async (argv) => {
    calls.push(argv);
    let stdout = "";
    let exit = 0;
    if (argv[1] === "rev-parse") stdout = `${SHA}\n`;
    if (argv[0] === "sh" && argv[2] === "command -v sandbox-exec") exit = haveSandbox ? 0 : 1;
    return { exit, stdout, stderr: "", seconds: 0 };
  };
  return { calls, run };
}

describe("darwin network block", () => {
  test("phase 2 runs under a sandbox-exec deny-network profile", async () => {
    const dir = tempDir("darwin-block-");
    const { calls, run } = fake(true);
    await prepare(manifest, dir, run, "darwin");
    const two = calls.at(-1) ?? [];
    expect(two.slice(0, 2)).toEqual(["sandbox-exec", "-p"]);
    expect(two[2]).toContain("(deny network*)");
    expect(two[2]).not.toMatch(/allow network\*/);
    expect(two.join(" ")).not.toContain("unshare");
  });

  test("a missing sandbox-exec fails and runs no test command", async () => {
    const dir = tempDir("darwin-block-");
    const { calls, run } = fake(false);
    await expect(prepare(manifest, dir, run, "darwin")).rejects.toThrow(
      "missing dependency: sandbox-exec",
    );
    expect(calls.some((c) => c.join(" ").includes("exec true"))).toBe(false);
  });

  test("linux keeps unshare -rn", async () => {
    const dir = tempDir("darwin-block-");
    const { calls, run } = fake(true);
    await prepare(manifest, dir, run, "linux");
    expect(calls.at(-1)?.slice(0, 3)).toEqual(["unshare", "-rn", "--"]);
  });
});
