import { describe, expect, test } from "bun:test";
import { err } from "../../../src/core/result.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import type { TransportError } from "../../../src/remote/transport.ts";
import {
  ProbeLiveRequest,
  type WorkerCallError,
  workerClient,
} from "../../../src/remote/worker.ts";
import { ran, sequencedTransport } from "../../helpers/fake-transport.ts";

const ID = "11111111-1111-4111-8111-111111111111";

const REQUEST: StartRequest = {
  attempt: ID,
  card: StartRequest.shape.card.parse("MOX-9"),
  project: "p1",
  repo_path: "/r/a",
  brief: "Card MOX-9",
  card_text: { connection: "one", title: "T", description: "D" },
};

const STARTED = {
  result: "started",
  session_id: ID,
  name: "eng:MOX-9",
  handle: "h1",
  cwd: "/r/a/.devd/worktrees/MOX-9",
  branch: "devd/MOX-9",
  secret_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};

/** A client over a transport that answers with this stdout, and the transport. */
function over(stdout: string, code = 0) {
  const transport = sequencedTransport([ran(code, stdout)]);
  return { client: workerClient(transport), transport };
}

const line = (o: object) => `${JSON.stringify(o)}\n`;

describe("workerClient calls", () => {
  test("start sends devd worker start with the request on stdin and a 180 s timeout", async () => {
    const { client, transport } = over(line(STARTED));
    await client.start("a", REQUEST);
    expect(transport.calls).toHaveLength(1);
    const call = transport.calls[0];
    expect(call?.machine).toBe("a");
    expect(call?.argv).toEqual(["devd", "worker", "start"]);
    expect(call?.opts.timeoutMs).toBe(180_000);
    expect(call?.opts.stdin).toBe(JSON.stringify(REQUEST));
    expect(StartRequest.safeParse(JSON.parse(call?.opts.stdin ?? "")).success).toBe(true);
  });

  test("live sends {} with a 30 s timeout", async () => {
    const { client, transport } = over(
      line({ result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 }),
    );
    await client.live("a");
    expect(transport.calls[0]?.argv).toEqual(["devd", "worker", "live"]);
    // hygiene-allow real-deadline: an expected value, not a wait.
    expect(transport.calls[0]?.opts).toEqual({ timeoutMs: 30_000, stdin: "{}" });
  });

  test("status and stop send the session id", async () => {
    const status = over(line({ result: "unknown", session_id: ID }));
    await status.client.status("a", ID);
    expect(status.transport.calls[0]?.argv).toEqual(["devd", "worker", "status"]);
    expect(status.transport.calls[0]?.opts).toEqual({
      // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
      timeoutMs: 30_000,
      stdin: JSON.stringify({ session_id: ID }),
    });
    const stop = over(line({ result: "unknown", session_id: ID }));
    await stop.client.stop("b", ID);
    expect(stop.transport.calls[0]?.machine).toBe("b");
    expect(stop.transport.calls[0]?.argv).toEqual(["devd", "worker", "stop"]);
    expect(stop.transport.calls[0]?.opts.stdin).toBe(JSON.stringify({ session_id: ID }));
    // The call outlasts the clean-exit wait, `systemctl stop` and the survivor kill.
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    expect(stop.transport.calls[0]?.opts.timeoutMs).toBe(180_000);
  });

  test("pane sends styled only when asked", async () => {
    const plain = over(line({ result: "ok", text: "t" }));
    await plain.client.pane("a", ID, 40);
    expect(plain.transport.calls[0]?.opts.stdin).toBe(
      JSON.stringify({ session_id: ID, lines: 40 }),
    );
    const off = over(line({ result: "ok", text: "t" }));
    await off.client.pane("a", ID, 40, false);
    expect(off.transport.calls[0]?.opts.stdin).toBe(JSON.stringify({ session_id: ID, lines: 40 }));
    const on = over(line({ result: "ok", text: "t" }));
    await on.client.pane("a", ID, 40, true);
    expect(on.transport.calls[0]?.opts.stdin).toBe(
      JSON.stringify({ session_id: ID, lines: 40, styled: true }),
    );
  });

  test("resume sends the session id and the message", async () => {
    const { client, transport } = over(line({ result: "unknown", session_id: ID }));
    await client.resume("a", ID, "carry on");
    expect(transport.calls[0]?.argv).toEqual(["devd", "worker", "resume"]);
    expect(JSON.parse(transport.calls[0]?.opts.stdin ?? "")).toEqual({
      session_id: ID,
      message: "carry on",
    });
    expect(transport.calls[0]?.opts.timeoutMs).toBe(30_000);
  });
});

const FAILED = { result: "failed", reason: "no room" };

describe("workerClient replies", () => {
  test("every start reply shape parses", async () => {
    for (const reply of [STARTED, { ...STARTED, result: "already-running" }, FAILED]) {
      const res = await over(line(reply)).client.start("a", REQUEST);
      expect<unknown>(res).toEqual({ ok: true, value: reply });
    }
  });

  test("every live reply shape parses", async () => {
    const sessions = {
      result: "ok",
      sessions: [{ session_id: ID, name: "eng:MOX-9" }],
      foreign: [],
      load1: 0.1,
      cores: 4,
    };
    for (const reply of [
      sessions,
      { result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 },
      { ...sessions, box: { n: 2, cap: 2 } },
      FAILED,
    ]) {
      const res = await over(line(reply)).client.live("a");
      expect<unknown>(res).toEqual({ ok: true, value: reply });
    }
  });

  test("every status reply shape parses", async () => {
    const seen = { session_id: ID, name: "eng:MOX-9", handle: "h1", cwd: "/w" };
    const replies = [
      { result: "running", ...seen },
      { result: "stopped", ...seen },
      { result: "unknown", session_id: ID },
      FAILED,
    ];
    for (const reply of replies) {
      const res = await over(line(reply)).client.status("a", ID);
      expect<unknown>(res).toEqual({ ok: true, value: reply });
    }
  });

  test("every stop reply shape parses, with and without warnings", async () => {
    const seen = { session_id: ID, name: "eng:MOX-9" };
    const replies = [
      { result: "stopped", ...seen, warnings: [] },
      { result: "stopped", ...seen, warnings: ["unit was already inactive"] },
      { result: "stopped", ...seen },
      { result: "already-gone", ...seen },
      { result: "unknown", session_id: ID },
      FAILED,
    ];
    for (const reply of replies) {
      const res = await over(line(reply)).client.stop("a", ID);
      expect<unknown>(res).toEqual({ ok: true, value: reply });
    }
  });

  test("every resume reply shape parses", async () => {
    const replies = [
      { result: "resumed", session_id: ID, name: "eng:MOX-9", secret_hash: "a".repeat(64) },
      { result: "unknown", session_id: ID },
      FAILED,
    ];
    for (const reply of replies) {
      const res = await over(line(reply)).client.resume("a", ID, "go");
      expect<unknown>(res).toEqual({ ok: true, value: reply });
    }
  });

  test("a resume whose reply ssh lost is sent again and the second reply is the answer", async () => {
    const again = {
      result: "already-running",
      session_id: ID,
      name: "eng:MOX-9",
      secret_hash: "b".repeat(64),
    };
    const transport = sequencedTransport([ran(255), ran(0, line(again))]);
    const res = await workerClient(transport).resume("a", ID, "go");
    expect<unknown>(res).toEqual({ ok: true, value: again });
    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[1]).toEqual(transport.calls[0]);
  });

  test("a lost resume reply whose first call did no work gets the resumed reply", async () => {
    const done = {
      result: "resumed",
      session_id: ID,
      name: "eng:MOX-9",
      secret_hash: "c".repeat(64),
    };
    const transport = sequencedTransport([ran(255), ran(0, line(done))]);
    expect<unknown>(await workerClient(transport).resume("a", ID, "go")).toEqual({
      ok: true,
      value: done,
    });
  });

  test("a repeat that times out is no-answer after two calls", async () => {
    // hygiene-allow real-deadline: an expected value, not a wait.
    const timeout: TransportError = { kind: "timeout", timeoutMs: 30_000 };
    const transport = sequencedTransport([ran(255), err(timeout), ran(0, line(FAILED))]);
    const res = await workerClient(transport).resume("a", ID, "go");
    expect(!res.ok && res.error.kind).toBe("no-answer");
    expect(transport.calls).toHaveLength(2);
  });

  test("a resume whose reply is lost twice fails after two calls", async () => {
    const transport = sequencedTransport([ran(255), ran(255), ran(0, line(FAILED))]);
    const res = await workerClient(transport).resume("a", ID, "go");
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error.kind).toBe("bad-reply");
    expect(transport.calls).toHaveLength(2);
  });

  test("a resume that got a reply, and a lost reply of another verb, are not sent again", async () => {
    const answered = sequencedTransport([ran(255, line(FAILED)), ran(0, line(FAILED))]);
    expect((await workerClient(answered).resume("a", ID, "go")).ok).toBe(true);
    expect(answered.calls).toHaveLength(1);
    const status = sequencedTransport([ran(255), ran(0, line(FAILED))]);
    expect((await workerClient(status).status("a", ID)).ok).toBe(false);
    expect(status.calls).toHaveLength(1);
  });

  test("a failed reply is read from the reply, not the exit code", async () => {
    const calls = [
      (c: ReturnType<typeof workerClient>) => c.start("a", REQUEST),
      (c: ReturnType<typeof workerClient>) => c.live("a"),
      (c: ReturnType<typeof workerClient>) => c.status("a", ID),
      (c: ReturnType<typeof workerClient>) => c.stop("a", ID),
      (c: ReturnType<typeof workerClient>) => c.resume("a", ID, "go"),
    ];
    for (const call of calls) {
      expect<unknown>(await call(over(line(FAILED), 1).client)).toEqual({
        ok: true,
        value: FAILED,
      });
    }
  });

  test("a reply with surrounding whitespace parses", async () => {
    const res = await over(`\n  ${JSON.stringify(FAILED)}  \n\n`).client.start("a", REQUEST);
    expect<unknown>(res).toEqual({ ok: true, value: FAILED });
  });
});

describe("workerClient exit codes", () => {
  const NOT_FOUND = "bash: devd: command not found\n";
  const errorOf = async (code: number, stdout: string, stderr: string) => {
    const client = workerClient(sequencedTransport([ran(code, stdout, stderr)]));
    const res = await client.start("w1", REQUEST);
    return res.ok ? null : res.error;
  };

  test("exit 127 with an empty stdout is not-run and names the alias, code and stderr line", async () => {
    expect(await errorOf(127, "", NOT_FOUND)).toEqual({
      kind: "not-run",
      detail: "devd worker start did not run on w1 (exit 127): bash: devd: command not found",
    });
  });

  test("exit 126 is not-run too", async () => {
    expect(await errorOf(126, "", "bash: /x/devd: Permission denied\n")).toEqual({
      kind: "not-run",
      detail: "devd worker start did not run on w1 (exit 126): bash: /x/devd: Permission denied",
    });
  });

  test("an empty stderr says no output, and the first non-blank line is used", async () => {
    expect((await errorOf(127, "", ""))?.detail).toContain("(exit 127): no output");
    expect((await errorOf(127, "\n", "\nfirst\nsecond\n"))?.detail).toContain("(exit 127): first");
  });

  test("exit 127 with a valid reply line is read as a normal reply", async () => {
    const client = workerClient(sequencedTransport([ran(127, line(STARTED))]));
    const res = await client.start("w1", REQUEST);
    expect(res.ok && res.value.result).toBe("started");
  });

  test("exit 1 with an empty stdout stays a bad-reply that names the exit and the first error line", async () => {
    const error = await errorOf(1, "", "\nfirst\nsecond\n");
    expect(error).toEqual({ kind: "bad-reply", detail: "the reply is empty (exit 1): first" });
    expect((await errorOf(255, "", ""))?.detail).toBe("the reply is empty (exit 255): no output");
    expect((await errorOf(1, "", "x".repeat(500)))?.detail).toHaveLength(
      "the reply is empty (exit 1): ".length + 200,
    );
    expect((await errorOf(127, "", "x".repeat(500)))?.detail).toEndWith(`: ${"x".repeat(200)}`);
  });

  test("exit 127 with a bad reply on stdout stays a bad-reply", async () => {
    expect((await errorOf(127, "not json\n", NOT_FOUND))?.kind).toBe("bad-reply");
  });
});

describe("workerClient bad replies", () => {
  const bad = async (stdout: string, code = 0) => {
    const res = await over(stdout, code).client.start("a", REQUEST);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("accepted a bad reply");
    expect(res.error.kind).toBe("bad-reply");
  };

  test("empty stdout", async () => {
    await bad("");
    await bad("  \n");
  });

  test("two JSON lines", async () => {
    await bad(line(FAILED) + line(FAILED));
    await bad(line(STARTED) + line(FAILED));
  });

  test("one JSON object spread over several lines", async () => {
    await bad(`${JSON.stringify(FAILED, null, 2)}\n`);
    await bad(`{"result": "failed",\r\n"reason": "x"}`);
  });

  test("JSON followed by text", async () => {
    await bad(`${line(STARTED)}done\n`);
  });

  test("text before the JSON", async () => {
    await bad(`warning: x\n${line(STARTED)}`);
  });

  test("text that is not JSON", async () => {
    await bad("bash: devd: command not found\n", 127);
  });

  test("a reply with an unknown key", async () => {
    await bad(line({ ...STARTED, extra: 1 }));
    await bad(line({ ...FAILED, code: 1 }));
  });

  test("a started reply without a handle", async () => {
    const { handle: _handle, ...rest } = STARTED;
    await bad(line(rest));
  });

  test("a reply for another verb", async () => {
    const res = await over(
      line({ result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 }),
    ).client.status("a", ID);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe("bad-reply");
    const started = await over(line(STARTED)).client.live("a");
    expect(started.ok).toBe(false);
  });

  test("a JSON value that is not an object", async () => {
    await bad("[]");
    await bad("null");
    await bad('"started"');
  });
});

describe("workerClient errors", () => {
  const errorOf = async (e: TransportError | "throw"): Promise<WorkerCallError> => {
    const transport = sequencedTransport([e === "throw" ? "throw" : err(e)]);
    const res = await workerClient(transport).start("a", REQUEST);
    if (res.ok) throw new Error("expected an error");
    return res.error;
  };

  test("a timeout and a thrown exception are no-answer", async () => {
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    expect((await errorOf({ kind: "timeout", timeoutMs: 180_000 })).kind).toBe("no-answer");
    expect((await errorOf("throw")).kind).toBe("no-answer");
  });

  test("every other transport error is not-run", async () => {
    const errors: TransportError[] = [
      { kind: "unreachable", detail: "no route" },
      { kind: "key-rejected", detail: "denied" },
      { kind: "host-key-changed", detail: "changed" },
      { kind: "spawn-failed", executable: "ssh", detail: "ENOENT" },
      { kind: "unknown-machine", machine: "a" },
      { kind: "invalid-request", detail: "bad" },
    ];
    for (const e of errors) expect((await errorOf(e)).kind).toBe("not-run");
  });

  test("the detail says what went wrong", async () => {
    expect((await errorOf({ kind: "unreachable", detail: "no route" })).detail).toContain(
      "no route",
    );
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    expect((await errorOf({ kind: "timeout", timeoutMs: 180_000 })).detail).toContain("180000");
  });
});

const NAMES: ["usage" | "idle"][] = [["usage"], ["idle"]];

describe("workerClient usage and idle", () => {
  const TOKENS = {
    input_tokens: 1,
    cache_read_tokens: 2,
    cache_creation_tokens: 3,
    output_tokens: 4,
  };
  const usageOk = { result: "ok", session_id: ID, usage: TOKENS };
  const idleOk = { result: "ok", session_id: ID, idle_s: 42 };
  // The assertion comes first, so a client without the verb fails by assertion, not by a crash.
  const verbs = {
    usage: {
      ok: usageOk,
      call: (c: ReturnType<typeof workerClient>) => {
        expect(typeof c.usage).toBe("function");
        return c.usage("a", ID);
      },
    },
    idle: {
      ok: idleOk,
      call: (c: ReturnType<typeof workerClient>) => {
        expect(typeof c.idle).toBe("function");
        return c.idle("a", ID);
      },
    },
  };

  test.each(NAMES)("%s sends the session id with a 30 s timeout", async (v) => {
    const { client, transport } = over(line(verbs[v].ok));
    await verbs[v].call(client);
    expect(transport.calls[0]?.argv).toEqual(["devd", "worker", v]);
    expect(transport.calls[0]?.opts).toEqual({
      // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
      timeoutMs: 30_000,
      stdin: JSON.stringify({ session_id: ID }),
    });
  });

  test("every reply shape parses, null included", async () => {
    for (const reply of [
      usageOk,
      { ...usageOk, usage: null },
      { result: "unknown", session_id: ID },
      FAILED,
    ])
      expect<unknown>(await verbs.usage.call(over(line(reply)).client)).toEqual({
        ok: true,
        value: reply,
      });
    for (const reply of [
      idleOk,
      { ...idleOk, idle_s: 0 },
      { ...idleOk, idle_s: null },
      { result: "unknown", session_id: ID },
      FAILED,
    ])
      expect<unknown>(await verbs.idle.call(over(line(reply)).client)).toEqual({
        ok: true,
        value: reply,
      });
  });

  const { usage: _usage, ...noUsage } = usageOk;
  const { idle_s: _idle, ...noIdleS } = idleOk;
  const { input_tokens: _in, ...missingToken } = TOKENS;
  const common = (okReply: object): [string, string][] => [
    ["an unknown key", line({ ...okReply, extra: 1 })],
    ["a wrong result", line({ ...okReply, result: "running" })],
    ["two lines", line(okReply) + line(okReply)],
    [
      "no session_id",
      line(Object.fromEntries(Object.entries(okReply).filter(([k]) => k !== "session_id"))),
    ],
  ];
  const usageBad: [string, string][] = [
    ...common(usageOk),
    ["no usage key", line(noUsage)],
    ["a missing token field", line({ ...usageOk, usage: missingToken })],
    ["an extra token field", line({ ...usageOk, usage: { ...TOKENS, extra: 1 } })],
    ["a negative token", line({ ...usageOk, usage: { ...TOKENS, output_tokens: -1 } })],
    ["a fractional token", line({ ...usageOk, usage: { ...TOKENS, output_tokens: 1.5 } })],
    ["a nonnumeric token", line({ ...usageOk, usage: { ...TOKENS, output_tokens: "4" } })],
  ];
  const idleBad: [string, string][] = [
    ...common(idleOk),
    ["no idle_s key", line(noIdleS)],
    ["a negative idle_s", line({ ...idleOk, idle_s: -1 })],
    ["a fractional idle_s", line({ ...idleOk, idle_s: 1.5 })],
    ["a nonnumeric idle_s", line({ ...idleOk, idle_s: "42" })],
  ];

  test.each(usageBad)("usage with %s is a bad reply", async (_what, stdout) => {
    const res = await verbs.usage.call(over(stdout).client);
    expect(!res.ok && res.error.kind).toBe("bad-reply");
  });

  test.each(idleBad)("idle with %s is a bad reply", async (_what, stdout) => {
    const res = await verbs.idle.call(over(stdout).client);
    expect(!res.ok && res.error.kind).toBe("bad-reply");
  });

  test.each(NAMES)("%s: a timeout is no-answer", async (v) => {
    // hygiene-allow real-deadline: an expected value, not a wait.
    const transport = sequencedTransport([err({ kind: "timeout", timeoutMs: 30_000 })]);
    const res = await verbs[v].call(workerClient(transport));
    expect(!res.ok && res.error.kind).toBe("no-answer");
  });
});

describe("workerClient activity", () => {
  const activityOk = { result: "ok", session_id: ID, quiet_s: 301, tool_running: false };
  // The assertion comes first, so a client without the verb fails by assertion, not by a crash.
  const call = (c: ReturnType<typeof workerClient>) => {
    expect(typeof c.activity).toBe("function");
    return c.activity("a", ID);
  };

  test("sends the session id with a 30 s timeout", async () => {
    const { client, transport } = over(line(activityOk));
    await call(client);
    expect(transport.calls[0]?.argv).toEqual(["devd", "worker", "activity"]);
    expect(transport.calls[0]?.opts).toEqual({
      // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
      timeoutMs: 30_000,
      stdin: JSON.stringify({ session_id: ID }),
    });
  });

  test("every reply shape parses, a null tool reading included", async () => {
    for (const reply of [
      activityOk,
      { ...activityOk, quiet_s: 0, tool_running: true },
      { ...activityOk, tool_running: null },
      { result: "unknown", session_id: ID },
      FAILED,
    ])
      expect<unknown>(await call(over(line(reply)).client)).toEqual({ ok: true, value: reply });
  });

  const { quiet_s: _quiet, ...noQuiet } = activityOk;
  const { tool_running: _tool, ...noTool } = activityOk;
  const bad: [string, string][] = [
    ["an unknown key", line({ ...activityOk, extra: 1 })],
    ["a wrong result", line({ ...activityOk, result: "running" })],
    ["two lines", line(activityOk) + line(activityOk)],
    ["no quiet_s", line(noQuiet)],
    ["no tool_running", line(noTool)],
    ["a negative quiet_s", line({ ...activityOk, quiet_s: -1 })],
    ["a fractional quiet_s", line({ ...activityOk, quiet_s: 1.5 })],
    ["a null quiet_s", line({ ...activityOk, quiet_s: null })],
    ["a nonboolean tool_running", line({ ...activityOk, tool_running: "yes" })],
  ];
  test.each(bad)("a reply with %s is a bad reply", async (_what, stdout) => {
    const res = await call(over(stdout).client);
    expect(!res.ok && res.error.kind).toBe("bad-reply");
  });

  test("a timeout is no-answer", async () => {
    // hygiene-allow real-deadline: an expected value, not a wait.
    const transport = sequencedTransport([err({ kind: "timeout", timeoutMs: 30_000 })]);
    const res = await call(workerClient(transport));
    expect(!res.ok && res.error.kind).toBe("no-answer");
  });
});

describe("worker strict probe protocol", () => {
  const request: ProbeLiveRequest = {
    session_id: ID,
    name: "tl:p",
    runtime: "claude",
    handle: "h",
    attempt_hash: "a".repeat(64),
    timeout_ms: 500,
  };
  test("forwards exact identity, budget and abort signal", async () => {
    const { client, transport } = over(
      line({ result: "ok", session_id: ID, attempt_hash: "a".repeat(64), live: true }),
    );
    const controller = new AbortController();
    expect(await client.probeLive?.("vm1", request, controller.signal)).toMatchObject({
      ok: true,
      value: { live: true },
    });
    expect(transport.calls).toHaveLength(1);
    expect(transport.calls[0]).toMatchObject({
      machine: "vm1",
      argv: ["devd", "worker", "probe-live"],
      // hygiene-allow real-deadline: an expected transport option; no timer runs.
      opts: { timeoutMs: 500, stdin: JSON.stringify(request) },
    });
    expect(transport.calls[0]?.opts.signal).toBe(controller.signal);
  });
  test("invalid requests and pre-abort never reach transport", async () => {
    const { client, transport } = over("");
    for (const over of [
      { timeout_ms: 0 },
      { timeout_ms: NaN },
      { attempt_hash: "invalid" },
      { session_id: "name" },
    ]) {
      expect((await client.probeLive?.("vm1", { ...request, ...over }))?.ok).toBe(false);
    }
    expect(ProbeLiveRequest.safeParse({ ...request, runtime: "unsupported" }).success).toBe(false);
    const controller = new AbortController();
    controller.abort();
    expect((await client.probeLive?.("vm1", request, controller.signal))?.ok).toBe(false);
    expect(transport.calls).toHaveLength(0);
  });
  test("unknown old-worker verb and malformed replies never become a positive", async () => {
    for (const text of [
      "",
      "{}",
      line({ result: "ok", session_id: ID, attempt_hash: "a".repeat(64), live: "true" }),
      line({ result: "ok", session_id: ID, live: true }),
    ]) {
      expect((await over(text).client.probeLive?.("vm1", request))?.ok).toBe(false);
    }
    const transport = sequencedTransport([ran(2, "", "devd worker: unknown command\n")]);
    expect(await workerClient(transport).probeLive?.("vm1", request)).toMatchObject({
      ok: false,
      error: { kind: "unknown-verb" },
    });
  });
});
