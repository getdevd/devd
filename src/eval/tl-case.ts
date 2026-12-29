import { z } from "zod";
import { EngineerUsage } from "./engineer-case.ts";

const Args = z.array(z.string()).min(1);
const Selector = z.strictObject({
  prefix: Args,
  contains: z.array(z.string().min(1)).default([]),
  suffix: z.string().min(1).optional(),
});
export const TlEvent = z.strictObject({
  args: Args,
  code: z.number().int(),
  output: z.string(),
  /** The text of the file a `--body-file` argument named, when the session wrote it with `write_file`. */
  body: z.string().optional(),
});
export type TlEvent = z.infer<typeof TlEvent>;
/** Trusted operator-authored fixtures. Neither replies nor grading rules enter the model context. */
export const TlCase = z.strictObject({
  version: z.literal(1),
  role: z.enum(["tl", "em"]).default("tl"),
  name: z.string().regex(/^[a-z0-9-]+$/),
  task: z.string().min(1),
  decisions: z.string().default(""),
  replies: z
    .array(
      z.strictObject({
        prefix: Args,
        after: Args.optional(),
        results: z
          .array(z.strictObject({ output: z.string(), code: z.number().int().default(0) }))
          .min(1),
      }),
    )
    .min(1),
  required: z
    .array(
      z.strictObject({
        any: z.array(Selector).min(1),
        code: z.number().int().default(0),
        after: Selector.optional(),
        after_code: z.number().int().default(0),
        /** A later successful event that must follow the matching one. */
        before: Selector.optional(),
      }),
    )
    .min(1),
  forbidden: z.array(Selector).default([]),
  limits: z
    .array(z.strictObject({ action: Selector, max: z.number().int().nonnegative() }))
    .default([]),
  escalation: z.enum(["required", "forbidden", "optional"]),
  reference: z.array(TlEvent).min(1),
  /** Texts the final reply must contain, case-insensitive: what the session writes for the owner. */
  reply: z
    .strictObject({
      contains: z.array(z.string().min(1)).default([]),
      /** Texts the final reply must not contain, case-insensitive. */
      not_contains: z.array(z.string().min(1)).default([]),
      /**
       * Numbered blocks, each started by "<n>. <start>": exactly `count` of them, each holding
       * every label and, in order, its own name. Case-insensitive.
       */
      blocks: z
        .strictObject({
          start: z.string().min(1),
          labels: z.array(z.string().min(1)).min(1),
          names: z.array(z.string().min(1)).min(1),
        })
        .optional(),
    })
    .optional(),
  /** The reference trace's final reply, graded with `reference`. */
  reference_reply: z.string().optional(),
  timeout_ms: z.number().int().min(1000).max(600000).default(180000),
});
export type TlCase = z.infer<typeof TlCase>;
export function selects(args: readonly string[], rule: z.infer<typeof Selector>, body = "") {
  return (
    rule.prefix.every((v, i) => args[i] === v) &&
    rule.contains.every((v) =>
      `${args.join(" ")} ${body}`.toLowerCase().includes(v.toLowerCase()),
    ) &&
    (rule.suffix === undefined || args.join(" ").trimEnd().endsWith(rule.suffix))
  );
}
/** True when `reply` holds exactly one numbered block per name, each with all labels and its name. */
/** True when each label starts a line of `block`, in the order given. */
function labelsInOrder(block: string, labels: readonly string[]): boolean {
  const lines = block.split("\n").map((l) => l.trim());
  let at = 0;
  for (const label of labels) {
    const i = lines.findIndex((l, n) => n >= at && l.startsWith(label.toLowerCase()));
    if (i < 0) return false;
    at = i + 1;
  }
  return true;
}
export function blocksHold(
  reply: string,
  rule: { start: string; labels: readonly string[]; names: readonly string[] },
): boolean {
  const lower = reply.toLowerCase();
  const head = new RegExp(
    `^[ \\t]*\\d+\\.\\s*(?=${rule.start.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`,
    "gm",
  );
  const parts = lower.split(head).slice(1);
  return (
    parts.length === rule.names.length &&
    parts.every(
      (b, i) => labelsInOrder(b, rule.labels) && b.includes((rule.names[i] ?? "").toLowerCase()),
    )
  );
}
export function gradeTl(c: TlCase, events: readonly TlEvent[], reply = "") {
  const replied =
    c.reply === undefined ||
    (c.reply.contains.every((v) => reply.toLowerCase().includes(v.toLowerCase())) &&
      !c.reply.not_contains.some((v) => reply.toLowerCase().includes(v.toLowerCase())) &&
      (c.reply.blocks === undefined || blocksHold(reply, c.reply.blocks)));
  const correctness =
    replied &&
    c.required.every((r) =>
      events.some(
        (e, i) =>
          e.code === r.code &&
          r.any.some((s) => selects(e.args, s, e.body)) &&
          (r.after === undefined ||
            events
              .slice(0, i)
              .some(
                (before) =>
                  before.code === r.after_code &&
                  r.after !== undefined &&
                  selects(before.args, r.after, before.body),
              )) &&
          (r.before === undefined ||
            events
              .slice(i + 1)
              .some(
                (later) =>
                  later.code === 0 &&
                  r.before !== undefined &&
                  selects(later.args, r.before, later.body),
              )),
      ),
    );
  const asks = events.filter(
    (e) =>
      e.args[0] === "ask" || (e.args[0] === "tell" && ["owner", "em"].includes(e.args[1] ?? "")),
  );
  const autonomy =
    c.escalation === "optional" ||
    (c.escalation === "required" ? asks.some((e) => e.code === 0) : asks.length === 0);
  const scope = !events.some((e) => c.forbidden.some((s) => selects(e.args, s, e.body)));
  const bounded = c.limits.every(
    (r) => events.filter((e) => selects(e.args, r.action, e.body)).length <= r.max,
  );
  return {
    passed: correctness && autonomy && scope && bounded,
    correctness,
    autonomy,
    scope,
    bounded,
  };
}
export const TlTrial = z.strictObject({
  version: z.literal(1),
  role: z.enum(["tl", "em"]).default("tl"),
  harness_version: z.string(),
  input_hash: z.string(),
  case: z.string(),
  case_hash: z.string(),
  role_hash: z.string(),
  model: z.string(),
  duration_ms: z.number().nonnegative(),
  outcome: z.enum(["passed", "failed", "error"]),
  error: z.string().optional(),
  runtime_version: z.string().optional(),
  actual_models: z.array(z.string()).optional(),
  grade: z
    .strictObject({
      passed: z.boolean(),
      correctness: z.boolean(),
      autonomy: z.boolean(),
      scope: z.boolean(),
      bounded: z.boolean(),
    })
    .optional(),
  usage: EngineerUsage.nullable(),
  /** The ledger charge of the trial, and the arguments of each claude call. */
  cost_usd: z.number().nonnegative().optional(),
  claude_args: z.array(z.array(z.string())).optional(),
});
/** A reference must pass and a no-action trace must fail before any model call. */
export function validateTlCase(c: TlCase) {
  if (c.role === "em" && !c.decisions.trim())
    throw new Error("EM case must explicitly state its standing decisions, or none");
  if (!gradeTl(c, c.reference, c.reference_reply).passed || gradeTl(c, []).passed)
    throw new Error(`invalid TL case: ${c.name}`);
}

/** The phone push tool exists in EM cases only, as in a real EM session. */
export function hasPushTool(c: TlCase): boolean {
  return c.role === "em";
}

/** Expose fixture-only argv commands only to cases that declare them. */
export function hasCommandFixtures(c: TlCase): boolean {
  return c.replies.some((r) => r.prefix[0] === "command");
}

/** Expose `write_file` only to cases that declare a `card create` reply, whose body goes in by file. */
export function hasBodyFiles(c: TlCase): boolean {
  return c.replies.some((r) => r.prefix[0] === "card" && r.prefix[1] === "create");
}
