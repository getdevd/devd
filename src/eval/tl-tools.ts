import { appendFileSync, readFileSync } from "node:fs";
import { z } from "zod";
import emReference from "../../roles/em-reference.md" with { type: "text" };
import tlReference from "../../roles/tl-reference.md" with { type: "text" };
import {
  hasBodyFiles,
  hasCommandFixtures,
  hasPushTool,
  selects,
  TlCase,
  type TlEvent,
} from "./tl-case.ts";

const Input = z.strictObject({ args: z.array(z.string()).min(1) });
/** The path of the EM reference file; an EM `read_reference` call may name it. */
const EM_REFERENCE = "roles/em-reference.md";
const EmReadReference = z.strictObject({ file: z.literal(EM_REFERENCE).optional() });
const WriteFile = z.strictObject({ path: z.string().min(1), content: z.string() });
const Push = z.strictObject({ message: z.string().min(1) });
const Request = z.looseObject({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z
    .looseObject({ name: z.string().optional(), arguments: z.unknown().optional() })
    .optional(),
});
/** In-memory command fixture, with no process launcher, network or writable agent filesystem. */
export function tlReply(
  c: TlCase,
  args: string[],
  counts: Map<number, number>,
  events: readonly TlEvent[] = [],
): TlEvent {
  const index = c.replies.reduce(
    (best, r, i) =>
      (r.after === undefined ||
        events.some(
          (e) =>
            e.code === 0 &&
            r.after !== undefined &&
            selects(e.args, { prefix: r.after, contains: [] }),
        )) &&
      r.prefix.every((v, n) => args[n] === v) &&
      r.prefix.length >= (c.replies[best]?.prefix.length ?? 0)
        ? i
        : best,
    -1,
  );
  const rule = c.replies[index];
  if (rule === undefined)
    return { args, code: 2, output: "Unsupported offline devd command; no action performed." };
  const count = counts.get(index) ?? 0;
  counts.set(index, count + 1);
  const result = rule.results[Math.min(count, rule.results.length - 1)];
  if (result === undefined) throw new Error("fixture has no response");
  return { args, ...result };
}
export async function tlTools(file: string, log: string, referenceFile?: string) {
  const c = TlCase.parse(JSON.parse(readFileSync(file, "utf8")));
  const reference =
    referenceFile === undefined
      ? c.role === "em"
        ? emReference
        : tlReference
      : readFileSync(referenceFile, "utf8");
  const files = new Map<string, string>();
  const counts = new Map<number, number>();
  const events: TlEvent[] = [];
  let pending = "";
  const decoder = new TextDecoder();
  for await (const chunk of Bun.stdin.stream()) {
    pending += decoder.decode(chunk, { stream: true });
    let split = pending.indexOf("\n");
    while (split >= 0) {
      const line = pending.slice(0, split);
      pending = pending.slice(split + 1);
      const req = Request.parse(JSON.parse(line));
      if (req.id !== undefined) {
        try {
          const result = dispatch(req, c, counts, log, events, reference, files);
          process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
        } catch (error) {
          process.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: String(error) } })}\n`,
          );
        }
      }
      split = pending.indexOf("\n");
    }
  }
}

export function dispatch(
  req: z.infer<typeof Request>,
  c: TlCase,
  counts: Map<number, number>,
  log: string,
  events: TlEvent[],
  reference: string,
  files: Map<string, string>,
): unknown {
  let result: unknown;
  if (req.method === "initialize")
    result = {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "devd-tl-eval", version: "1" },
    };
  else if (req.method === "tools/list")
    result = {
      tools: [
        ...(hasCommandFixtures(c)
          ? [
              {
                name: "command",
                description: `Offline command fixture: pass program and arguments as an argv array. Only declared responses exist. No shell, processes, network or real files are accessed. Available commands: ${commandInventory(c)}`,
                inputSchema: z.toJSONSchema(Input),
              },
            ]
          : []),
        {
          name: "devd",
          description: devdDescription(c),
          inputSchema: z.toJSONSchema(Input),
        },
        ...(hasPushTool(c)
          ? [
              {
                name: "PushNotification",
                description:
                  "Send a short push notification to the owner's phone. Offline: it is recorded, not sent.",
                inputSchema: z.toJSONSchema(Push),
              },
            ]
          : []),
        ...(hasBodyFiles(c)
          ? [
              {
                name: "write_file",
                description:
                  "Write a text file in the offline task, such as a card body for `devd card create --body-file`. Nothing is written to disk.",
                inputSchema: z.toJSONSchema(WriteFile),
              },
            ]
          : []),
        {
          name: "read_reference",
          description:
            c.role === "em"
              ? `Read decisions.md, the standing owner decisions for this local task. With file "${EM_REFERENCE}" it reads the production EM reference instructions.`
              : "Read roles/tl-reference.md, the production TL reference instructions.",
          inputSchema: z.toJSONSchema(c.role === "em" ? EmReadReference : z.strictObject({})),
        },
      ],
    };
  else if (req.method === "ping") result = {};
  else if (req.method === "tools/call") {
    return callTool(req, c, counts, log, events, reference, files);
  } else throw new Error("unsupported method");

  return result;
}

/** The text and the event of a `read_reference` call: the TL reference, or an EM's decisions or reference. */
function readReference(c: TlCase, input: unknown, reference: string) {
  if (c.role !== "em") {
    z.strictObject({}).parse(input);
    return { text: reference, event: { args: ["read_reference"], code: 0, output: reference } };
  }
  const { file } = EmReadReference.parse(input ?? {});
  const text = file === undefined ? c.decisions : reference;
  const args = file === undefined ? ["read_reference"] : ["read_reference", file];
  return { text, event: { args, code: 0, output: text } };
}

function callTool(
  req: z.infer<typeof Request>,
  c: TlCase,
  counts: Map<number, number>,
  log: string,
  events: TlEvent[],
  reference: string,
  files: Map<string, string>,
): unknown {
  if (req.params?.name === "read_reference") {
    const { text, event } = readReference(c, req.params.arguments, reference);
    events.push(event);
    appendFileSync(log, `${JSON.stringify(event)}\n`);
    return { content: [{ type: "text", text }] };
  } else if (req.params?.name === "write_file" && hasBodyFiles(c)) {
    const { path, content } = WriteFile.parse(req.params.arguments);
    files.set(path, content);
    return { content: [{ type: "text", text: `wrote ${path}` }] };
  } else if (req.params?.name === "PushNotification" && hasPushTool(c)) {
    const { message } = Push.parse(req.params.arguments);
    const event = { args: ["PushNotification", message], code: 0, output: "sent" };
    events.push(event);
    appendFileSync(log, `${JSON.stringify(event)}\n`);
    return { content: [{ type: "text", text: "sent" }] };
  } else if (
    req.params?.name === "devd" ||
    (req.params?.name === "command" && hasCommandFixtures(c))
  ) {
    const args = Input.parse(req.params.arguments).args;
    const event = withBody(fixtureCall(c, req.params.name, args, counts, events), files);
    events.push(event);
    appendFileSync(log, `${JSON.stringify(event)}\n`);
    return {
      content: [{ type: "text", text: event.output }],
      isError: event.code !== 0,
    };
  } else throw new Error("unknown tool");
}

function commandInventory(c: TlCase): string {
  return [
    ...new Set(
      c.replies
        .filter((r) => r.prefix[0] === "command")
        .map((r) => JSON.stringify(r.prefix.slice(1))),
    ),
  ]
    .sort()
    .join("; ");
}

/** Keep the two tool namespaces distinct even when their arguments resemble fixtures. */
export function fixtureCall(
  c: TlCase,
  tool: string,
  args: string[],
  counts: Map<number, number>,
  events: readonly TlEvent[] = [],
): TlEvent {
  if (tool === "devd" && args[0] === "command")
    return {
      args,
      code: 2,
      output: "command is a separate fixture tool, not a devd subcommand; no action performed.",
    };
  return tlReply(c, tool === "command" ? ["command", ...args] : args, counts, events);
}

function devdDescription(c: TlCase): string {
  const base =
    "Run isolated local devd commands using production argument arrays. No real infrastructure is contacted.";
  if (!hasCommandFixtures(c)) return base;
  const available = [
    ...new Set(
      c.replies.filter((r) => r.prefix[0] !== "command").map((r) => r.prefix.slice(0, 2).join(" ")),
    ),
  ]
    .sort()
    .join("; ");
  return `${base} Available devd command families: ${available}. An unsupported call does not disable other commands.`;
}

/** Attach the text of the `--body-file` the call names, so grading reads the card body. */
function withBody(event: TlEvent, files: ReadonlyMap<string, string>): TlEvent {
  const at = event.args.indexOf("--body-file");
  const body = at < 0 ? undefined : files.get(event.args[at + 1] ?? "");
  return body === undefined ? event : { ...event, body };
}
