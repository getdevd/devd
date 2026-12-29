import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../../src/core/clock.ts";
import { MemoryLogger } from "../../../../src/core/log.ts";
import { readChange } from "../../../../src/gates/review/change.ts";
import { tempDir } from "../../../helpers/tmp.ts";

const BASE = "a".repeat(40);
const MID = "b".repeat(40);
const HEAD = "c".repeat(40);
const originalSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => Reflect.set(Bun, "spawn", originalSpawn));

function config(root: string, branch: string) {
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd/config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      default_branch: branch,
    }),
  );
}

function parseResult(
  args: string[],
  root: string,
  tree: string,
  refs: Record<string, string>,
): string | undefined {
  if (args[1] === "--show-toplevel") return tree;
  if (args.includes("--git-common-dir")) return join(root, ".git");
  if (args.includes("HEAD^{commit}")) return HEAD;
  if (args.includes(`${HEAD}^{tree}`)) return "d".repeat(40);
  if (args.includes("--quiet")) return refs[(args.at(-1) ?? "").replace(/\^\{commit\}$/, "")];
  throw new Error(`unexpected rev-parse: ${args.join(" ")}`);
}

function gitResult(
  args: string[],
  root: string,
  tree: string,
  refs: Record<string, string>,
): string | undefined {
  if (args[0] === "rev-parse") return parseResult(args, root, tree, refs);
  if (args[0] === "merge-base" && args[2] === HEAD) return refs[args[1] ?? ""];
  if (args[0] === "diff")
    return args.includes("--name-only")
      ? "file.txt\0"
      : "diff --git a/file.txt b/file.txt\n+change\n";
  if (args[0] === "show" && args[1] === `${HEAD}:file.txt`) return "change\n";
  throw new Error(`unexpected git: ${args.join(" ")}`);
}

function fixture(branch: string, remote = false) {
  const root = tempDir("review-base-");
  const tree = join(root, "worktree");
  mkdirSync(tree);
  const refs: Record<string, string> = { [`refs/heads/${branch}`]: BASE };
  if (remote) refs[`refs/remotes/origin/${branch}`] = MID;
  const commands: string[][] = [];
  const stream = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(text));
        c.close();
      },
    });
  Reflect.set(Bun, "spawn", (argv: string[]) => {
    const args = argv.slice(3);
    commands.push(args);
    if (argv[0] !== "git" || argv[1] !== "-C" || argv[2] !== tree)
      throw new Error(`unexpected command: ${argv.join(" ")}`);
    const out = gitResult(args, root, tree, refs);
    const code = out === undefined ? 1 : 0;
    return {
      pid: 2147483646,
      stdout: stream(out ?? ""),
      stderr: stream(code ? "unknown ref" : ""),
      exited: Promise.resolve(code),
      exitCode: code,
      signalCode: null,
    };
  });
  const clock = new FakeClock();
  return { root, tree, refs, commands, deps: { clock, logger: new MemoryLogger(clock) } };
}

async function assertBase(f: ReturnType<typeof fixture>, ref: string, commit: string) {
  const change = await readChange(f.tree, undefined, f.deps);
  expect(change.ok).toBe(true);
  if (change.ok) expect(change.value.baseCommit).toBe(commit);
  expect(f.commands).toContainEqual(["merge-base", ref, HEAD]);
}

describe("readChange base branch", () => {
  test("a worktree without a config reads default_branch from the main checkout", async () => {
    const f = fixture("master");
    config(f.root, "master");
    await assertBase(f, "refs/heads/master", BASE);
  });
  test("the base is origin's copy of the default branch when there is one", async () => {
    const f = fixture("master", true);
    config(f.root, "master");
    await assertBase(f, "refs/remotes/origin/master", MID);
  });
  test("with no config anywhere the base is main", async () => {
    const f = fixture("main");
    await assertBase(f, "refs/heads/main", BASE);
  });
  test("a config in the worktree has no effect", async () => {
    const f = fixture("master");
    config(f.root, "master");
    config(f.tree, "trunk");
    f.refs["refs/heads/trunk"] = MID;
    await assertBase(f, "refs/heads/master", BASE);
  });
});
