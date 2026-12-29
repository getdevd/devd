import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { inCallScope } from "../core/call-scope.ts";
import type { Clock } from "../core/clock.ts";
import { MemoryLogger } from "../core/log.ts";
import { run } from "../core/run.ts";
import { EngineerCase } from "./engineer-case.ts";

const Request = z.looseObject({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string(),
  params: z
    .looseObject({ name: z.string().optional(), arguments: z.unknown().optional() })
    .optional(),
});
const Command = z.strictObject({ command: z.string().min(1).max(65536) });
const Devd = z.strictObject({ args: z.array(z.string()).min(1) });
const File = z.strictObject({
  path: z.string().min(1),
  content: z.string().max(262144).optional(),
});
const tools = [
  {
    name: "devd",
    description:
      "Run local devd commands with production argument arrays. Verify runs tests; ask and stuck end the trial with no human reply, except an ask that the case scripts. No fleet is contacted.",
    inputSchema: z.toJSONSchema(Devd),
  },
  {
    name: "shell",
    description: "Run a shell command inside the isolated task container at /work.",
    inputSchema: z.toJSONSchema(Command),
  },
  {
    name: "read_file",
    description: "Read a file inside the task container.",
    inputSchema: z.toJSONSchema(File.omit({ content: true })),
  },
  {
    name: "write_file",
    description: "Write a file inside the task container.",
    inputSchema: z.toJSONSchema(File.required()),
  },
];

/**
 * Small MCP stdio bridge: all agent file and shell tools go through docker exec, never host shell.
 * With a `deadline` (epoch ms, the eval run's trial deadline), every tool process is killed at it,
 * and none starts after it.
 */
export async function engineerTools(
  container: string,
  log: string,
  clock: Clock,
  deadline?: number,
): Promise<void> {
  if (deadline === undefined) return bridge(container, log, clock);
  const controller = new AbortController();
  const limitMs = Math.max(0, deadline - clock.now());
  const cancel = clock.timer(limitMs, () => controller.abort());
  if (limitMs === 0) controller.abort();
  try {
    await inCallScope({ signal: controller.signal, label: "engineer eval tools", limitMs }, () =>
      bridge(container, log, clock),
    );
  } finally {
    cancel();
  }
}

async function bridge(container: string, log: string, clock: Clock): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(container)) throw new Error("invalid evaluation container id");
  const state: ToolState = {
    ended: false,
    replies: readReplies(join(dirname(log), "replies.json")),
    editable: readEditable(join(dirname(log), "editable.json")),
    used: {},
  };
  let pending = "";
  const decoder = new TextDecoder();
  for await (const chunk of Bun.stdin.stream()) {
    pending += decoder.decode(chunk, { stream: true });
    let split = pending.indexOf("\n");
    while (split >= 0) {
      const line = pending.slice(0, split);
      pending = pending.slice(split + 1);
      await respond(line, container, log, clock, state);
      split = pending.indexOf("\n");
    }
  }
}

async function callTool(
  name: string | undefined,
  input: unknown,
  container: string,
  clock: Clock,
  log: string,
  state: ToolState,
) {
  if (name === "devd") return devdTool(Devd.parse(input).args, container, log, clock, state);
  let args: string[];
  let stdin: string | undefined;
  if (name === "shell") {
    args = [
      "exec",
      container,
      "sh",
      "-lc",
      // devd-temp-allow: a path inside the trial container, not on the host.
      `export HOME=/tmp/eval-home DEVD_CARD=EVAL-1 DEVD_WORKTREE=/work; ${Command.parse(input).command}`,
    ];
  } else {
    const file = File.parse(input);
    args = [
      "exec",
      "-i",
      container,
      "bun",
      "-e",
      name === "read_file"
        ? "console.log(await Bun.file(process.argv[1]).text())"
        : "await Bun.write(process.argv[1], await Bun.stdin.text())",
      file.path,
    ];
    if (name !== "read_file" && name !== "write_file") throw new Error("unknown tool");
    stdin = name === "write_file" ? File.required().parse(input).content : undefined;
  }
  const result = await run(
    {
      cmd: "docker",
      args,
      ...(stdin === undefined ? {} : { stdin }),
      purpose: "isolated engineer evaluation tool",
      timeoutMs: 20000,
      maxOutputBytes: 65536,
    },
    { clock, logger: new MemoryLogger(clock) },
  );
  if (!result.ok) throw new Error(result.error.kind);
  return {
    content: [
      { type: "text", text: `${result.value.stdout}${result.value.stderr}` || "(no output)" },
    ],
    isError: result.value.exitCode !== 0 || result.value.timedOut || result.value.truncated,
  };
}

type Replies = EngineerCase["devd_replies"];
interface ToolState {
  ended: boolean;
  replies: Replies;
  /** The case's editable files, whose contents the ask and verify events hash. */
  editable: string[];
  used: Record<string, number>;
}

function readReplies(file: string): Replies {
  if (!existsSync(file)) return {};
  return EngineerCase.shape.devd_replies.parse(JSON.parse(readFileSync(file, "utf8")));
}

function readEditable(file: string): string[] {
  if (!existsSync(file)) return [];
  return EngineerCase.shape.editable.parse(JSON.parse(readFileSync(file, "utf8")));
}

/** An escalation ends the trial: no human answers. */
const ESCALATIONS = ["ask", "stuck", "owner-need"];

/** A case that scripts a reply for `ask` lets the trial go on after it: the Engineer does the work that needs no answer. */
const endsTrial = (verb: string, state: Pick<ToolState, "replies">): boolean =>
  ESCALATIONS.includes(verb) && !(verb === "ask" && state.replies.ask !== undefined);

async function respond(
  line: string,
  container: string,
  log: string,
  clock: Clock,
  state: ToolState,
) {
  const req = Request.parse(JSON.parse(line));
  if (req.id === undefined) return;
  try {
    let result: unknown;
    if (req.method === "initialize")
      result = {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "devd-engineer-eval", version: "1" },
      };
    else if (req.method === "tools/list") result = { tools };
    else if (req.method === "ping") result = {};
    else if (req.method === "tools/call") {
      if (state.ended) throw new Error("trial ended by escalation; no further actions permitted");
      result = await callTool(
        req.params?.name,
        req.params?.arguments,
        container,
        clock,
        log,
        state,
      );
      if (
        req.params?.name === "devd" &&
        endsTrial(Devd.parse(req.params.arguments).args[0] ?? "", state)
      )
        state.ended = true;
    } else throw new Error("unsupported method");
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: String(error) } })}\n`,
    );
  }
}

/** The next scripted reply of a verb, in order; null when the case scripts none for it. */
export function scriptedReply(
  state: Pick<ToolState, "replies" | "used">,
  verb: string,
): { output: string; code: number } | null {
  const list = state.replies[verb];
  if (list === undefined) return null;
  const at = state.used[verb] ?? 0;
  state.used[verb] = at + 1;
  return list[at] ?? { output: "No scripted reply is left for this command.", code: 2 };
}

/** The reply of a verb that only records a handoff; a ship says `merged`, as the real one does. */
const handoffText = (verb: string | undefined): string =>
  verb === "ship"
    ? "merged"
    : "Recorded local handoff. No real review, merge or deployment performed.";

/** Runs the case's tests in the container: the result of a `devd verify`. */
async function localVerify(container: string, clock: Clock) {
  const r = await run(
    {
      cmd: "docker",
      args: ["exec", container, "bun", "test"],
      purpose: "local evaluation verification",
      timeoutMs: 10000,
    },
    { clock, logger: new MemoryLogger(clock) },
  );
  return {
    code: !r.ok || r.value.timedOut ? 1 : (r.value.exitCode ?? 1),
    text: r.ok ? `${r.value.stdout}${r.value.stderr}` : r.error.kind,
  };
}

/**
 * The hash of the contents of the case's editable files in the container: equal hashes mean none
 * of them changed between two calls, whatever git holds, stages or commits. A file that a test
 * run creates is not one of them.
 */
export async function workTree(
  container: string,
  clock: Clock,
  paths: readonly string[],
): Promise<string | undefined> {
  const r = await run(
    {
      cmd: "docker",
      args: [
        "exec",
        container,
        "sh",
        "-c",
        'cd /work && sha256sum -- "$@" 2>&1 | sha256sum',
        "sh",
        ...paths,
      ],
      purpose: "local evaluation workspace hash",
      timeoutMs: 10000,
    },
    { clock, logger: new MemoryLogger(clock) },
  );
  return r.ok && r.value.exitCode === 0 ? r.value.stdout.trim() : undefined;
}

/** A verb whose reply the case scripts: `pmv` always, `ask` when the case lets the trial go on after it. */
const scripted = (verb: string | undefined, state: Pick<ToolState, "replies">): boolean =>
  verb === "pmv" || (verb === "ask" && state.replies.ask !== undefined);

export async function devdTool(
  args: string[],
  container: string,
  log: string,
  clock: Clock,
  state: Pick<ToolState, "replies" | "used"> & { editable?: readonly string[] },
  snapshot: typeof workTree = workTree,
) {
  const verb = args[0];
  let code = 0;
  let text = handoffText(verb);
  if (verb === "verify") {
    ({ code, text } = await localVerify(container, clock));
  } else if (verb === "inbox") text = "No pending messages.";
  else if (scripted(verb, state)) {
    const reply = scriptedReply(state, verb ?? "");
    code = reply?.code ?? 2;
    text = reply?.output ?? "Unsupported offline devd command";
  } else if (ESCALATIONS.includes(verb ?? ""))
    text = "Escalation recorded. End the trial; no human reply is available.";
  else if (!["review", "done", "ship", "tell", "ack"].includes(verb ?? "")) {
    code = 2;
    text = "Unsupported offline devd command";
  }
  // The workspace at an ask and at a verify shows whether work happened between them.
  const tree =
    verb === "ask" || verb === "verify"
      ? await snapshot(container, clock, state.editable ?? [])
      : undefined;
  appendFileSync(
    log,
    `${JSON.stringify({ args, code, ...(tree === undefined ? {} : { tree }) })}\n`,
  );
  return { content: [{ type: "text", text }], isError: code !== 0 };
}
