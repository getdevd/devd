import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { type LogRecord, MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { codexOnce } from "../../../src/sessions/codex/once.ts";
import { commandTree, FakeProc } from "../../helpers/fake-proc.ts";
import { tempDir } from "../../helpers/tmp.ts";

const AnswerRequest = z.object({
  criteria: z.array(
    z.object({
      n: z.number(),
      verdict: z.string(),
      evidence: z.string(),
      waiver_kind: z.enum(["gate_time", "no_environment", "none"]).optional(),
    }),
  ),
});
const stream = (text: string, usage = true) =>
  [
    { type: "item.completed", item: { type: "agent_message", text } },
    ...(usage
      ? [
          {
            type: "turn.completed",
            usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 2 },
          },
        ]
      : []),
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");
const stdout = stream('{"pass":true}');
const output = (changes: Partial<RunOutput> = {}): RunOutput => ({
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout,
  stderr: "",
  truncated: false,
  durationMs: 1,
  ...changes,
});

/** The provider rejects an object schema if any property is absent from required. */
function providerSchema(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  if ("properties" in value && value.properties !== null && typeof value.properties === "object") {
    const required = "required" in value && Array.isArray(value.required) ? value.required : [];
    for (const key of Object.keys(value.properties)) {
      if (!required.includes(key)) throw new Error(`provider schema: missing required ${key}`);
    }
  }
  for (const nested of Object.values(value)) providerSchema(nested);
}

test("the real verifier schema satisfies provider required-property constraints", async () => {
  let calls = 0;
  const clock = new FakeClock(1);
  const answer: z.infer<typeof AnswerRequest> = {
    criteria: [{ n: 1, verdict: "PASS", evidence: "retained proof", waiver_kind: "none" }],
  };
  const runner = codexOnce({
    clock,
    logger: new MemoryLogger(clock),
    env: {},
    model: "configured-codex",
    exec: async (req) => {
      calls++;
      const path = req.args?.[(req.args?.indexOf("--output-schema") ?? -1) + 1] ?? "";
      const schema = JSON.parse(readFileSync(path, "utf8"));
      providerSchema(schema);
      expect(schema.properties.criteria.items.properties.waiver_kind.enum).toEqual([
        "gate_time",
        "no_environment",
        "none",
      ]);
      return ok(output({ stdout: stream(JSON.stringify(answer)) }));
    },
  });
  const result = await runner.once({
    prompt: "check",
    cwd: "/scratch",
    timeoutMs: 321,
    schema: AnswerRequest,
  });
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.value.value).toEqual(answer);
  expect(calls).toBe(1);
});

test("one-shot Codex refuses a request for no tool and starts no process", async () => {
  let started = 0;
  const clock = new FakeClock(1);
  const runner = codexOnce({
    clock,
    logger: new MemoryLogger(clock),
    model: "configured-codex",
    env: {},
    exec: async () => {
      started++;
      return ok(output());
    },
  });
  const res = await runner.once({
    prompt: "check",
    cwd: "/scratch",
    timeoutMs: 321,
    noTools: true,
    schema: z.object({ pass: z.boolean() }),
  });
  expect(res.ok).toBe(false);
  expect(!res.ok && res.error.kind).toBe("once-failed");
  expect(started).toBe(0);
});

test.each([false, true])(
  "one-shot Codex forwards deadline and command restriction (noBash=%s)",
  async (noBash) => {
    let observed: RunRequest | undefined;
    let schemaPath = "";
    const clock = new FakeClock(1);
    const runner = codexOnce({
      clock,
      logger: new MemoryLogger(clock),
      model: "configured-codex",
      env: { HOME: "/home/test", PATH: "/bin" },
      exec: async (req) => {
        observed = req;
        schemaPath = req.args?.[(req.args?.indexOf("--output-schema") ?? -1) + 1] ?? "";
        expect(JSON.parse(readFileSync(schemaPath, "utf8")).type).toBe("object");
        return ok(output());
      },
    });
    expect(
      await runner.once({
        prompt: "check",
        cwd: "/scratch",
        timeoutMs: 321,
        noBash,
        schema: z.object({ pass: z.boolean() }),
      }),
    ).toEqual(
      ok({
        value: { pass: true },
        usage: {
          input_tokens: 7,
          cache_read_tokens: 3,
          cache_creation_tokens: 0,
          output_tokens: 2,
        },
      }),
    );
    expect(observed?.cmd).toBe("codex");
    expect(observed?.cwd).toBe("/scratch");
    expect(observed?.timeoutMs).toBe(321);
    expect(observed?.stdin).toBe("check");
    const args = observed?.args ?? [];
    const shell = args.indexOf("shell_tool");
    expect(args[shell - 1]).toBe(noBash ? "--disable" : "--enable");
    expect(args[args.indexOf("--sandbox") + 1]).toBe(noBash ? "read-only" : "danger-full-access");
    expect(args[args.indexOf("-m") + 1]).toBe("configured-codex");
    expect(args).toContain("--ignore-user-config");
    expect(args).toContain("mcp_servers={}");
    expect(existsSync(schemaPath)).toBe(false);
  },
);

test.each([
  { timedOut: true },
  { exitCode: 1 },
  { stdout: "not JSON" },
  { stdout: stream('{"pass":true}', false) },
  { stdout: stream('{"pass":"wrong"}') },
])("one-shot Codex failure never falls back or retries: %j", async (failure) => {
  const clock = new FakeClock(1);
  let calls = 0;
  const runner = codexOnce({
    clock,
    logger: new MemoryLogger(clock),
    env: {},
    model: "configured-codex",
    exec: async () => {
      calls++;
      return ok(output(failure));
    },
  });
  const result = await runner.once({
    prompt: "check",
    cwd: "/scratch",
    timeoutMs: 321,
    schema: z.object({ pass: z.boolean() }),
  });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error.kind).toBe("once-failed");
  expect(calls).toBe(1);
});

test("one-shot Codex shows only the first 200 characters of a long prose answer", async () => {
  const clock = new FakeClock(1);
  const runner = codexOnce({
    clock,
    logger: new MemoryLogger(clock),
    env: {},
    model: "configured-codex",
    exec: async () => ok(output({ stdout: stream(`${"a".repeat(200)}${"b".repeat(50)}`) })),
  });
  const result = await runner.once({
    prompt: "check",
    cwd: "/scratch",
    timeoutMs: 321,
    schema: z.object({ pass: z.boolean() }),
  });
  expect(result.ok).toBe(false);
  if (!result.ok && result.error.kind === "once-failed") {
    expect(result.error.detail).toContain("a".repeat(200));
    expect(result.error.detail).not.toContain("b");
  }
});

test("one-shot Codex names a prose answer as not JSON", async () => {
  const clock = new FakeClock(1);
  const runner = codexOnce({
    clock,
    logger: new MemoryLogger(clock),
    env: {},
    model: "configured-codex",
    exec: async () => ok(output({ stdout: stream("I can't do that") })),
  });
  const result = await runner.once({
    prompt: "check",
    cwd: "/scratch",
    timeoutMs: 321,
    schema: z.object({ pass: z.boolean() }),
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toEqual({
      kind: "once-failed",
      detail: 'not JSON: the output is not a JSON document: "I can\'t do that"',
    });
  }
});

test("one-shot Codex starts its process with the env the caller adds", async () => {
  let observed: RunRequest | undefined;
  const clock = new FakeClock(1);
  const runner = codexOnce({
    clock,
    logger: new MemoryLogger(clock),
    model: "configured-codex",
    env: { HOME: "/home/test", PATH: "/bin" },
    exec: async (req) => {
      observed = req;
      return ok(output());
    },
  });
  await runner.once({
    prompt: "check",
    cwd: "/scratch",
    timeoutMs: 321,
    env: { DEVD_READ_ONLY: "1" },
    schema: z.object({ pass: z.boolean() }),
  });
  expect(observed?.env?.DEVD_READ_ONLY).toBe("1");
  expect(observed?.env?.HOME).toBe("/home/test");
});

describe("a timed-out call says what it did", () => {
  const ev = (e: unknown) => `${JSON.stringify(e)}\n`;
  const started = (id: string) =>
    ev({ type: "item.started", item: { id, type: "command_execution" } });
  const done = (id: string) =>
    ev({ type: "item.completed", item: { id, type: "command_execution" } });
  const cmd = done("x");
  const turn = ev({
    type: "turn.completed",
    usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 },
  });
  const stall = ev({ type: "error", message: "Reconnecting... 2/5" });

  /** Hands each group of pieces to onStdout 100 000 ms apart from 100 000 ms, then times out at 512 000 ms. */
  async function timeout(groups: readonly (readonly string[])[], kept = groups.flat().join("")) {
    const clock = new FakeClock(0);
    const runner = codexOnce({
      clock,
      logger: new MemoryLogger(clock),
      env: {},
      model: "m",
      exec: async (_req, deps) => {
        for (const pieces of groups) {
          clock.advance(100_000);
          for (const p of pieces) deps.onStdout?.(p);
        }
        clock.advance(512_000 - clock.now());
        return ok(output({ exitCode: null, timedOut: true, stdout: kept }));
      },
    });
    const res = await runner.once({ prompt: "p", cwd: "/s", timeoutMs: 9, schema: AnswerRequest });
    return res.ok ? "ok" : res.error.detail;
  }

  // Lines split across pieces, as a pipe hands them on.
  const split = (s: string) => [s.slice(0, 7), s.slice(7, 40), s.slice(40)];

  test("counts the commands done, the quiet time and the last error, and no turns", async () => {
    expect(await timeout([split(cmd + cmd + turn + cmd + turn + stall)])).toBe(
      "timed out (3 commands done, last output 412 s before the limit, last error: Reconnecting... 2/5)",
    );
  });

  test("counts from the stream, not from the capped stdout", async () => {
    expect(await timeout([split(cmd + cmd + turn + cmd + turn + stall)], "")).toBe(
      "timed out (3 commands done, last output 412 s before the limit, last error: Reconnecting... 2/5)",
    );
  });

  test("no output, and no error part without an error event", async () => {
    expect(await timeout([])).toBe("timed out (no output)");
    expect(await timeout([[cmd + turn]])).toBe(
      "timed out (1 commands done, last output 412 s before the limit)",
    );
  });

  test("names the commands still running and how long the oldest ran", async () => {
    const stream = [split(started("a") + done("a") + started("b")), [started("c") + done("b")]];
    expect(await timeout(stream)).toBe(
      "timed out (2 commands done, 1 running for 312 s, last output 312 s before the limit)",
    );
    expect(await timeout([[started("a") + started("b")], [done("a")]])).toBe(
      "timed out (1 commands done, 1 running for 412 s, last output 312 s before the limit)",
    );
  });
});

describe("the command cut of a Codex call", () => {
  function runner(proc: FakeProc, killed: number[], clock: FakeClock, pastLine: boolean) {
    return codexOnce({
      clock,
      logger: new MemoryLogger(clock),
      env: {},
      model: "m",
      commandCut: { procDir: proc.dir, kill: (pid) => killed.push(pid) },
      exec: async (_req, deps) => {
        deps.onSpawn?.(100);
        clock.advance(pastLine ? 6_500 : 1_000);
        return ok(output());
      },
    });
  }
  const req = {
    prompt: "check",
    cwd: "/scratch",
    // hygiene-allow real-deadline: the fake clock moves the call; nothing waits on it.
    timeoutMs: 9_000,
    schema: z.object({ pass: z.boolean() }),
  };

  test("a command still running at two thirds of the call is killed, and no timer stays", async () => {
    const clock = new FakeClock(0);
    const proc = new FakeProc();
    commandTree(proc);
    const killed: number[] = [];
    const res = await runner(proc, killed, clock, true).once(req);
    expect(res.ok).toBe(true);
    expect([...new Set(killed)].sort()).toEqual([200, 201, 202]);
    expect(clock.pendingTimers()).toBe(0);
  });

  test("a call that ends before the line with no command kills nothing", async () => {
    const clock = new FakeClock(0);
    const proc = new FakeProc();
    proc.set(100, { ppid: 1, pgrp: 100, session: 100 });
    const killed: number[] = [];
    const res = await runner(proc, killed, clock, false).once(req);
    expect(res.ok).toBe(true);
    expect(killed).toEqual([]);
    expect(clock.pendingTimers()).toBe(0);
  });
});

describe("the trace of a failed Codex call", () => {
  const ev = (e: unknown) => `${JSON.stringify(e)}\n`;
  const events = [
    ev({ type: "thread.started", thread_id: "t" }),
    ev({
      type: "item.started",
      item: { id: "a", type: "command_execution", command: "make --token=abc" },
    }),
    ev({ type: "item.completed", item: { id: "r", type: "reasoning", text: "thinking" } }),
  ];
  const req = {
    prompt: "check",
    cwd: "/scratch",
    // hygiene-allow real-deadline: the fake clock moves the call; nothing waits on it.
    timeoutMs: 540_000,
    schema: z.object({ pass: z.boolean() }),
  };

  function runner(traceDir: string | undefined, end: Partial<RunOutput>, clock: FakeClock) {
    const proc = new FakeProc();
    proc.set(100, { ppid: 1, pgrp: 100, session: 100, name: "codex" });
    return codexOnce({
      clock,
      logger: new MemoryLogger(clock),
      env: {},
      model: "m",
      traceDir,
      commandCut: { procDir: proc.dir, kill: () => undefined },
      exec: async (_req, deps) => {
        deps.onSpawn?.(100);
        clock.advance(1_000);
        for (const e of events) deps.onStdout?.(e);
        clock.advance(511_000);
        return ok(output({ pid: 100, ...end }));
      },
    });
  }

  const traces = (dir: string) =>
    readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));

  test("a timed-out call keeps one trace; the result does not change", async () => {
    const dir = tempDir();
    const clock = new FakeClock(0);
    const res = await runner(dir, { exitCode: null, timedOut: true, stdout: "" }, clock).once(req);
    const plain = await runner(
      undefined,
      { exitCode: null, timedOut: true, stdout: "" },
      new FakeClock(0),
    ).once(req);
    expect(res).toEqual(plain);
    const [t, ...more] = traces(dir);
    expect(more).toEqual([]);
    expect(t).toMatchObject({
      runtime: "codex",
      outcome: "timeout",
      last_event: "item.completed:reasoning",
      last_event_ms: 1_000,
      silence_ms: 511_000,
      open_commands: { count: 1, oldest_ms: 1_000 },
    });
    // The rows of the 2 s sweeps and of the stop sweep.
    expect(t.samples.rows.length).toBeGreaterThan(200);
    expect(t.samples.rows.at(-1)[0]).toBe(512_000);
    expect(t.open_exes).toEqual(["make"]);
    expect(t.open_rows).toEqual([[0, 0]]);
    expect(JSON.stringify(t)).not.toContain("token");
    expect(clock.pendingTimers()).toBe(0);
  });

  test("a call that succeeds keeps no trace; an exit-code failure keeps one", async () => {
    const dir = tempDir();
    expect((await runner(dir, {}, new FakeClock(0)).once(req)).ok).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    expect((await runner(dir, { exitCode: 1 }, new FakeClock(0)).once(req)).ok).toBe(false);
    expect(traces(dir).map((t) => t.outcome)).toEqual(["exit-code"]);
  });
});

describe("the trace of a call that ends with no answer", () => {
  test("names the open command's executable, its output size and the message length", async () => {
    const ev = (e: unknown) => `${JSON.stringify(e)}\n`;
    const stream =
      ev({
        type: "item.started",
        item: {
          id: "a",
          type: "command_execution",
          command: "/bin/rg --password=hunter2 x",
          aggregated_output: "12345",
        },
      }) +
      ev({
        type: "item.completed",
        item: { id: "m", type: "agent_message", text: "checking the roles hunter2" },
      }) +
      ev({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
    const clock = new FakeClock(0);
    const dir = tempDir();
    const res = await codexOnce({
      clock,
      logger: new MemoryLogger(clock),
      env: {},
      model: "m",
      traceDir: dir,
      exec: async (_req, deps) => {
        deps.onStdout?.(stream);
        return ok(output({ pid: 7, stdout: stream }));
      },
    }).once({
      prompt: "check",
      cwd: "/scratch",
      // hygiene-allow real-deadline: the fake exec returns at once.
      timeoutMs: 540_000,
      schema: z.object({ pass: z.boolean() }),
    });
    expect(res.ok).toBe(false);
    const [name, ...more] = readdirSync(dir);
    expect(more).toEqual([]);
    const text = readFileSync(join(dir, name ?? ""), "utf8");
    const t = JSON.parse(text);
    expect(t.outcome).toBe("no-answer");
    expect(t.open_exes).toEqual(["rg"]);
    expect(t.open_rows).toEqual([[0, 5]]);
    expect(t.last_message_chars).toBe("checking the roles hunter2".length);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("password");
  });
});

describe("the end of a timed-out Codex call", () => {
  test("kills the call's whole group, and a failed log write changes no result", async () => {
    const clock = new FakeClock(0);
    const proc = new FakeProc();
    proc.set(100, { ppid: 1, pgrp: 100, session: 100 });
    // A member of the call's group that would outlive its leader, holding its output.
    proc.set(900, { ppid: 100, pgrp: 100, session: 100 });
    const killed: number[] = [];
    const runner = (end: Partial<RunOutput>) =>
      codexOnce({
        clock,
        logger: {
          log: (_record: LogRecord) => {
            throw new Error("disk full");
          },
        },
        env: {},
        model: "m",
        commandCut: { procDir: proc.dir, kill: (pid) => killed.push(pid) },
        exec: async (_req, deps) => {
          deps.onSpawn?.(100);
          clock.advance(1_000);
          return ok(output(end));
        },
      });
    const req = {
      prompt: "check",
      cwd: "/scratch",
      // hygiene-allow real-deadline: the fake clock moves the call; nothing waits on it.
      timeoutMs: 9_000,
      schema: z.object({ pass: z.boolean() }),
    };
    expect((await runner({}).once(req)).ok).toBe(true);
    expect(killed).toEqual([]);
    const res = await runner({ exitCode: null, timedOut: true, stdout: "" }).once(req);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.detail).toBe("timed out (no output)");
    expect(killed).toEqual(expect.arrayContaining([100, 900]));
  });
});

const messages = (...texts: string[]) =>
  [
    ...texts.map((text) => ({ type: "item.completed", item: { type: "agent_message", text } })),
    {
      type: "turn.completed",
      usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 2 },
    },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");

async function onceWith(text: string) {
  const clock = new FakeClock(1);
  const runner = codexOnce({
    clock,
    logger: new MemoryLogger(clock),
    env: {},
    model: "configured-codex",
    exec: async () => ok(output({ stdout: text })),
  });
  return runner.once({
    prompt: "check",
    cwd: "/scratch",
    timeoutMs: 321,
    schema: z.object({ pass: z.boolean() }),
  });
}

test("one-shot Codex takes the schema JSON message even when prose follows it", async () => {
  const result = await onceWith(messages('{"pass":true}', "I will now check the records."));
  expect(result).toEqual(
    ok({
      value: { pass: true },
      usage: {
        input_tokens: 7,
        cache_read_tokens: 3,
        cache_creation_tokens: 0,
        output_tokens: 2,
      },
    }),
  );
});

test("one-shot Codex with only prose messages fails as not JSON", async () => {
  const result = await onceWith(messages("I will check the records.", "Still checking."));
  expect(result.ok).toBe(false);
  if (!result.ok && result.error.kind === "once-failed") {
    expect(result.error.detail.startsWith("not JSON: the output is not a JSON document")).toBe(
      true,
    );
  }
});

test("a 1.3 MB command event does not cost the call its final answer", async () => {
  const big = JSON.stringify({
    type: "item.completed",
    item: { type: "command_execution", id: "c1", aggregated_output: "x".repeat(1_300_000) },
  });
  const full = `${big}\n${stdout}\n`;
  const clock = new FakeClock(1);
  const runner = codexOnce({
    clock,
    logger: new MemoryLogger(clock),
    env: {},
    model: "configured-codex",
    // Like run(): keep the start of the output up to the request's cap, 1 MiB by default.
    exec: async (req) => {
      const cap = req.maxOutputBytes ?? 1024 * 1024;
      const kept = Buffer.from(full).subarray(0, cap).toString();
      return ok(output({ stdout: kept, truncated: kept.length < full.length }));
    },
  });
  const result = await runner.once({
    prompt: "check",
    cwd: "/scratch",
    timeoutMs: 321,
    schema: z.object({ pass: z.boolean() }),
  });
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.value.value).toEqual({ pass: true });
    expect(result.value.usage.output_tokens).toBe(2);
  }
});
