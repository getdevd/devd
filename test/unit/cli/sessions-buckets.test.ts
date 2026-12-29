import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";

async function cli(home: string, argv: string[]) {
  let out = "";
  let err = "";
  const { factory } = fakeFactory({});
  const deps: CliDeps = {
    clock: new FakeClock(5_000),
    env: { HOME: home, DEVD_HOME: join(home, ".devd") },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("not used");
    },
    verifyResults: () => {
      throw new Error("not used");
    },
    runner: () => new StubRunner(),
    git: () => NO_GIT,
    codeHost: () => {
      throw new Error("not used");
    },
    readStdin: async () => "",
  };
  const code = await main(argv, deps);
  return { code, out, err };
}

const turn = (id: string, command: string, out: number) =>
  JSON.stringify({
    type: "assistant",
    message: {
      id,
      content: [{ type: "tool_use", id: "t", name: "Bash", input: { command } }],
      usage: {
        input_tokens: 1,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 3,
        output_tokens: out,
      },
    },
  });

describe("devd sessions --buckets", () => {
  test("exits 1 with no transcript for the id", async () => {
    const home = tempDir("devd-buckets-");
    const r = await cli(home, ["sessions", "--buckets", ID]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`no transcript for ${ID}`);
  });

  test("prints the buckets, the limit and other_commands, and leaves the home empty", async () => {
    const home = tempDir("devd-buckets-");
    mkdirSync(join(home, ".devd"));
    mkdirSync(join(home, ".claude", "projects", "p"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "projects", "p", `${ID}.jsonl`),
      [
        turn("a", `${["sleep"].join(" ")} 1`, 4),
        turn("b", "git status", 5),
        turn("c", "ls", 6),
        turn("d", "ls", 7),
        turn("e", "curl -s http://x", 8),
      ].join("\n"),
    );
    const text = await cli(home, ["sessions", "--buckets", ID]);
    expect(text.code).toBe(0);
    const rows = text.out
      .split("\n")
      .slice(0, 13)
      .map((r) => r.trim().split(/\s+/).join(" "));
    expect(rows).toEqual([
      "BUCKET TURNS INPUT CACHE_READ CACHE_CREATION OUTPUT",
      "verify 0 0 0 0 0",
      "review 0 0 0 0 0",
      "ship 0 0 0 0 0",
      "pmv 0 0 0 0 0",
      "test-run 0 0 0 0 0",
      "git 1 1 2 3 5",
      "devd 0 0 0 0 0",
      "wait 1 1 2 3 4",
      "other 3 3 6 9 21",
      "file 0 0 0 0 0",
      "other-tool 0 0 0 0 0",
      "no-tool 0 0 0 0 0",
    ]);
    expect(text.out).toContain("not the cost of the command it issued");
    expect(text.out.split("other_commands (turns, tokens)\n")[1]).toBe(
      "  ls  2  25\n  curl -s  1  14\n",
    );
    const json = JSON.parse((await cli(home, ["sessions", "--buckets", ID, "--json"])).out);
    const zero = {
      turns: 0,
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    };
    expect(json.buckets).toEqual({
      verify: zero,
      review: zero,
      ship: zero,
      pmv: zero,
      "test-run": zero,
      git: {
        turns: 1,
        input_tokens: 1,
        cache_read_tokens: 2,
        cache_creation_tokens: 3,
        output_tokens: 5,
      },
      devd: zero,
      wait: {
        turns: 1,
        input_tokens: 1,
        cache_read_tokens: 2,
        cache_creation_tokens: 3,
        output_tokens: 4,
      },
      other: {
        turns: 3,
        input_tokens: 3,
        cache_read_tokens: 6,
        cache_creation_tokens: 9,
        output_tokens: 21,
      },
      file: zero,
      "other-tool": zero,
      "no-tool": zero,
    });
    expect(json.other_commands).toEqual([
      { command: "ls", turns: 2, tokens: 25 },
      { command: "curl -s", turns: 1, tokens: 14 },
    ]);
    expect(typeof json.limit).toBe("string");
    expect(readdirSync(join(home, ".devd"))).toEqual([]);
  });
});
