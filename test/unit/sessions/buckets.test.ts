import { describe, expect, test } from "bun:test";
import type { BucketName } from "../../../src/sessions/claude/buckets.ts";
import { transcriptUsage } from "../../../src/sessions/claude/transcript.ts";

// Loaded here, not imported at the top, so a tree without the module fails by assertion.
const mod = await import("../../../src/sessions/claude/buckets.ts").catch(() => null);

function api() {
  expect(mod?.bucketsOf).toBeDefined();
  expect(mod?.BUCKET_NAMES).toBeDefined();
  if (mod === null) throw new Error("buckets module missing");
  return mod;
}

// Built at run time: these are strings to classify, never run.
const SLEEP = ["sleep"].join(" ");
const SLEEP_60 = `${SLEEP} 60`;

type U = [number, number, number, number];
type Block = Record<string, unknown>;

const bash = (command: unknown): Block => ({
  type: "tool_use",
  id: "toolu_1",
  name: "Bash",
  input: command === undefined ? {} : { command },
});
const tool = (name: string): Block => ({ type: "tool_use", id: "toolu_2", name, input: {} });
const text: Block = { type: "text", text: "hi" };

/** One assistant line carrying the given blocks, as Claude Code writes it. */
function line(id: string, blocks: Block[], usage: U = [1, 10, 100, 1000]): string {
  return JSON.stringify({
    type: "assistant",
    message: {
      id,
      role: "assistant",
      content: blocks,
      usage: {
        input_tokens: usage[0],
        cache_read_input_tokens: usage[1],
        cache_creation_input_tokens: usage[2],
        output_tokens: usage[3],
      },
    },
  });
}

/** The one bucket that holds the single turn of a transcript. */
function bucketOf(...lines: string[]): BucketName {
  const report = api().bucketsOf(lines.join("\n"));
  const hit = api().BUCKET_NAMES.filter((n) => report.buckets[n].turns > 0);
  expect(hit.length).toBe(1);
  return hit[0] ?? "other";
}

const bashBucket = (command: string) => bucketOf(line("m", [bash(command)]));

describe("bash classifier", () => {
  const table: [string, BucketName][] = [
    ["devd verify --card MOX-1 --check c.json", "verify"],
    ["cd /w && devd review --card MOX-1", "review"],
    ["devd review spec --card MOX-1", "review"],
    ["devd ship MOX-1 --follow", "ship"],
    ["devd pmv --card MOX-1", "pmv"],
    ["devd done --card MOX-1", "devd"],
    ["devd poll", "wait"],
    ["git commit -m x", "git"],
    [SLEEP_60, "wait"],
    ["tail -f x.log", "wait"],
    [`until devd inbox | grep x; do ${SLEEP} 5; done`, "wait"],
    ["bun run test:gate", "test-run"],
    ["bash scripts/test-run.sh", "test-run"],
    ["scripts/test-run.sh", "test-run"],
    ["bash scripts/lint.sh", "test-run"],
    ["bun test test/unit/a.test.ts", "test-run"],
    ["bun run lint:tsc", "test-run"],
    ["bun run build", "other"],
    ["tsc --noEmit", "test-run"],
    ["FOO=1 timeout 300 devd verify --card MOX-1", "verify"],
    ["time env A=1 git status", "git"],
    ["export A=1\necho hi\ngit status", "git"],
    ["echo 'a && git b'", "other"],
    ["ls -la", "other"],
    ["curl -s http://x", "other"],
    ["cd /w", "other"],
    ["echo $(git status)", "other"],
    ["echo $(printf ')'); git status", "git"],
    ['echo $(printf "("); git status', "git"],
  ];
  for (const [command, bucket] of table)
    test(`${JSON.stringify(command)} is ${bucket}`, () => {
      expect(bashBucket(command)).toBe(bucket);
    });
});

describe("tool classes and the first-block rule", () => {
  test("tool classes", () => {
    expect(bucketOf(line("m", [tool("Read")]))).toBe("file");
    expect(bucketOf(line("m", [tool("Task")]))).toBe("other-tool");
    expect(bucketOf(line("m", [text]))).toBe("no-tool");
    expect(bucketOf(line("m", [bash(undefined)]))).toBe("other");
    expect(bucketOf(line("m", [bash(7)]))).toBe("other");
  });

  test("the first tool_use block decides, in one line and over two lines", () => {
    const read = tool("Read");
    const git = bash("git status");
    expect(bucketOf(line("m", [read, git]))).toBe("file");
    expect(bucketOf(line("m", [git, read]))).toBe("git");
    expect(bucketOf(line("m", [read]), line("m", [git]))).toBe("file");
    expect(bucketOf(line("m", [git]), line("m", [read]))).toBe("git");
    expect(bucketOf(line("m", [text, git]))).toBe("git");
    expect(bucketOf(line("m", [text]), line("m", [git]))).toBe("git");
  });
});

const ZERO = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const own = (u: U) => ({
  turns: 1,
  input_tokens: u[0],
  cache_read_tokens: u[1],
  cache_creation_tokens: u[2],
  output_tokens: u[3],
});

describe("totals", () => {
  const m2: U = [2, 200, 0, 6];
  const transcript = [
    line("m1", [bash("devd verify --card MOX-1 --check c.json")], [1, 100, 10, 5]),
    line("m2", [text], m2),
    line("m2", [bash(SLEEP_60)], m2),
    line("m3", [tool("Read")], [3, 300, 0, 7]),
    line("m4", [bash("git status")], [4, 400, 20, 8]),
    line("m5", [text], [5, 500, 0, 9]),
    line("m6", [bash("ls")], [6, 600, 30, 10]),
    "{not json",
    JSON.stringify({ type: "assistant", message: { id: "m7", content: [bash("ls")] } }),
  ].join("\n");

  test("usage totals", () => {
    expect(transcriptUsage([{ path: "m.jsonl", text: transcript }])).toEqual({
      input_tokens: 21,
      cache_read_tokens: 2100,
      cache_creation_tokens: 60,
      output_tokens: 45,
    });
  });

  test("every message is in exactly one bucket with exactly its usage", () => {
    const { buckets } = api().bucketsOf(transcript);
    expect(Object.keys(buckets)).toEqual([...api().BUCKET_NAMES]);
    expect(buckets.verify).toEqual(own([1, 100, 10, 5]));
    expect(buckets.wait).toEqual(own(m2));
    expect(buckets.file).toEqual(own([3, 300, 0, 7]));
    expect(buckets.git).toEqual(own([4, 400, 20, 8]));
    expect(buckets["no-tool"]).toEqual(own([5, 500, 0, 9]));
    expect(buckets.other).toEqual(own([6, 600, 30, 10]));
    const filled = ["verify", "wait", "file", "git", "no-tool", "other"];
    for (const n of api().BUCKET_NAMES.filter((n) => !filled.includes(n)))
      expect(buckets[n]).toEqual({ turns: 0, ...ZERO });
    const all = Object.values(buckets);
    expect(all.reduce((s, b) => s + b.turns, 0)).toBe(6);
    expect(all.reduce((s, b) => s + b.input_tokens, 0)).toBe(21);
    expect(all.reduce((s, b) => s + b.cache_read_tokens, 0)).toBe(2100);
    expect(all.reduce((s, b) => s + b.cache_creation_tokens, 0)).toBe(60);
    expect(all.reduce((s, b) => s + b.output_tokens, 0)).toBe(45);
  });
});

describe("other_commands", () => {
  test("lists the ten biggest programs, most tokens first, keys cut to 40 characters", () => {
    const lines = Array.from({ length: 12 }, (_, i) =>
      line(`m${i}`, [bash(`prog${i} ${"x".repeat(50)}`)], [i + 1, 0, 0, 0]),
    );
    lines.push(line("dup", [bash(`prog11 ${"x".repeat(50)}`)], [1, 0, 0, 0]));
    lines.push(line("dup2", [bash(`prog11 ${"x".repeat(50)}`)], [1, 0, 0, 0]));
    const report = api().bucketsOf(lines.join("\n"));
    const list = report.other_commands;
    expect(list.length).toBe(10);
    expect(list.map((c) => c.tokens)).toEqual([14, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    expect(list.map((c) => c.turns)).toEqual([3, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
    expect(list[0]?.command).toBe(`prog11 ${"x".repeat(33)}`);
    expect(list.every((c) => c.command.length <= 40)).toBe(true);
    expect(list.reduce((s, c) => s + c.turns, 0)).toBe(12);
    expect(list.reduce((s, c) => s + c.tokens, 0)).toBe(77);
    expect(report.buckets.other.turns).toBe(14);
    expect(report.buckets.other.input_tokens).toBe(80);
  });

  test("a key is the first simple command's program and argument", () => {
    const report = api().bucketsOf(line("m", [bash("cd /w && ls -la")]));
    expect(report.other_commands.map((c) => c.command)).toEqual(["cd /w"]);
  });
});
