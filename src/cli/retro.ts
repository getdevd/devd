import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import {
  costText,
  findingCost,
  findingSizeRefusal,
  MAX_FINDING_TEXT,
  MAX_RESOURCE_CHARS,
  PATTERN_KIND,
  RESOURCE_NAME,
} from "../core/gap.ts";
import type { Store } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import { measureLines } from "../metrics/gap-measures.ts";
import { PATTERN_DAYS, patternLines, patternReport } from "../metrics/patterns.ts";
import { MEASURE_DAYS, retroMeasureLines, retroReport } from "../metrics/retro-measures.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { open } from "./message-delivery.ts";
import { viaHq } from "./messages.ts";
import { retroSolveCommand } from "./retro-solve.ts";

const USAGE = `usage: devd retro measures|patterns [--days <n>] [--at <time>] [--json]
       devd retro finding add <name> --shapes <id,id> --cause "<text>" --fix "<text>"
       devd retro solve --once
       devd retro propose --problem <event id> --file <path> --type tactical|structural
  measures  four groups of measures (autonomy, throughput, efficiency, tokens) and the request
            measures, each as a value over the days that end at --at (default now) and one value
            per day; --at is an ISO time or epoch milliseconds
  patterns  repeated losses of the window (7 days by default) that end at --at: one line per
            pattern with its count, cards, sessions, cost and id; it uses no model
  finding   only a session named retro:* may run it. It stores one finding of the day: the cause
            that joins the pattern shapes, and one fix. At most 3 new findings a run; the cost
            of the shapes must reach the size of a finding (4 idle slot-hours, 5 gate hours,
            120 session minutes, 5 million tokens, 20 messages, or 50 rows for a count only).
  solve     runs the slow loop of one queued retro period (the tick queues it, devd poll starts
            it): a solver and a reviewer for each finding, and one Todo card for the accepted
            finding of the largest cost, with the metric, direction and numeric target. At most
            1 card a day. It reads the tracker and writes only that card.
  propose   only a solver session of the retro may run it. It hands in one fix for one problem as
            a card text: the first line of the file is the title. \`tactical\` is a defect in one
            rule or function; \`structural\` changes who does what, a role or a table of the store.
`;

/** A time as epoch milliseconds or an ISO 8601 date-time; null for any other text. */
function parseAt(text: string): number | null {
  if (/^\d+$/.test(text)) return Number(text);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

const Flags = z.strictObject({
  days: z
    .string()
    .regex(/^[1-9][0-9]*$/, "--days is a whole number of days")
    .transform(Number)
    .optional(),
  at: z.string().optional(),
  json: z.boolean().optional(),
});

function usage(deps: CliDeps, why: string): number {
  deps.err(`devd retro: ${why}\n${USAGE}`);
  return EXIT_USAGE;
}

function measures(args: readonly string[], deps: CliDeps, name: "measures" | "patterns"): number {
  const parsed = parseCommand(
    args,
    { days: { type: "string" }, at: { type: "string" }, json: { type: "boolean" } },
    Flags,
    z.tuple([z.literal(name)]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const { days, at, json } = parsed.value.flags;
  const end = at === undefined ? deps.clock.now() : parseAt(at);
  if (end === null) return usage(deps, "--at is an ISO time such as 2026-12-08T23:00:00Z");
  const opened = open(deps, "retro");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  try {
    if (name === "patterns") {
      const found = patternReport(opened.store, end, days ?? PATTERN_DAYS);
      deps.out(
        json === true
          ? `${JSON.stringify(found, null, 2)}\n`
          : `${patternLines(found).join("\n")}\n`,
      );
      return EXIT_OK;
    }
    const report = retroReport(opened.store, opened.config, end, days ?? MEASURE_DAYS);
    if (json === true) {
      deps.out(`${JSON.stringify(report, null, 2)}\n`);
      return EXIT_OK;
    }
    const lines = [
      `${report.days} days to ${report.end}`,
      ...retroMeasureLines(report),
      "requests:",
      ...measureLines(report.requests),
    ];
    deps.out(`${lines.join("\n")}\n`);
    return EXIT_OK;
  } finally {
    opened.store.close();
  }
}

const MAX_NEW_FINDINGS = 3;
/** The states in which a finding already holds its shapes. */
const HOLDING = new Set(["open", "reported", "approved", "fix-landed"]);

const FindingFlags = z.strictObject({
  shapes: z.string().min(1),
  cause: z.string().trim().min(1).max(MAX_FINDING_TEXT),
  fix: z.string().trim().min(1).max(MAX_FINDING_TEXT),
});

function refuse(deps: CliDeps, why: string): number {
  deps.err(`devd retro: refused: ${why}\n`);
  return EXIT_FAIL;
}

/** Stores a finding, or adds today's cost to the finding that holds the shapes. */
function findingStore(
  store: Store,
  deps: CliDeps,
  session: string,
  name: string,
  shapes: readonly string[],
  cause: string,
  fix: string,
): number {
  const report = patternReport(store, deps.clock.now());
  const known = new Map(report.patterns.map((p) => [p.id, p]));
  const unknown = shapes.filter((id) => !known.has(id));
  if (unknown.length > 0)
    return refuse(deps, `shape ${unknown.join(", ")} is not in today's pattern list`);
  const costs = [...new Set(shapes)].flatMap((id) => {
    const p = known.get(id);
    return p === undefined ? [] : [{ count: p.count, costs: p.costs }];
  });
  const cost = findingCost(costs);
  const gaps = store.listGaps().filter((g) => g.finding !== null);
  const held = gaps.find(
    (g) => HOLDING.has(g.state) && g.finding?.shapes.some((id) => shapes.includes(id)),
  );
  if (held !== undefined) {
    const heldCosts = [...new Set(held.finding?.shapes ?? [])].flatMap((id) => {
      const p = known.get(id);
      return p === undefined ? [] : [{ count: p.count, costs: p.costs }];
    });
    store.addGapChange(held.id, "check", session, { result: "seen", cost: findingCost(heldCosts) });
    deps.out(`already in finding ${held.id}\n`);
    return EXIT_OK;
  }
  const size = findingSizeRefusal(costs);
  if (size !== null) return refuse(deps, size);
  const mine = gaps.filter((g) => g.finding?.run === session).length;
  if (mine >= MAX_NEW_FINDINGS)
    return refuse(deps, `the run holds ${MAX_NEW_FINDINGS} new findings, the limit`);
  const taken = store.listGaps().find((g) => g.cause_kind === PATTERN_KIND && g.resource === name);
  if (taken !== undefined)
    return refuse(deps, `the name ${name} is finding ${taken.id}; use another name`);
  const id = store.saveGap({
    project: "",
    cause_kind: PATTERN_KIND,
    resource: name,
    state: "open",
    cards: [],
    count_at_report: 0,
    waiting_at: store.now(),
    landed_at: null,
    finding: { cause, fix, shapes: [...new Set(shapes)], cost, run: session },
  });
  deps.out(`finding ${id} is stored: ${costText(cost)}\n`);
  return EXIT_OK;
}

function finding(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { shapes: { type: "string" }, cause: { type: "string" }, fix: { type: "string" } },
    FindingFlags,
    z.tuple([z.literal("finding"), z.literal("add"), z.string()]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const name = parsed.value.positionals[2];
  if (!RESOURCE_NAME.test(name) || name.length > MAX_RESOURCE_CHARS)
    return usage(deps, "the name is lower case words joined by hyphens, at most 60 characters");
  const shapes = parsed.value.flags.shapes
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x !== "");
  if (shapes.length === 0) return usage(deps, "--shapes needs at least one shape id");
  const opened = open(deps, "retro");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  try {
    const caller = callerOf(deps.env, opened.store);
    const session = caller.ok && caller.value.kind === "session" ? caller.value.from : null;
    const row = session === null ? null : opened.store.getSession(session);
    if (row === null || !row.name.startsWith("retro:"))
      return refuse(deps, "only a session named retro:* may store a finding");
    return opened.store.atomicallyNow(() =>
      findingStore(
        opened.store,
        deps,
        row.name,
        name,
        shapes,
        parsed.value.flags.cause,
        parsed.value.flags.fix,
      ),
    );
  } finally {
    opened.store.close();
  }
}

const ProposeFlags = z.strictObject({
  problem: z
    .string()
    .regex(/^[1-9][0-9]*$/, "--problem is the id of a retro.problem event")
    .transform(Number),
  file: z.string().min(1),
  type: z.enum(["tactical", "structural"]),
});

/** The largest proposal file, in bytes. */
const MAX_PROPOSAL_BYTES = 100_000;

/** The text of a proposal file, or why it cannot be handed in. */
function proposalText(file: string): { text: string } | { problem: string } {
  let text: string;
  try {
    if (!statSync(file).isFile()) return { problem: `${file} is not a file` };
    text = readFileSync(file, "utf8");
  } catch (e) {
    return { problem: `cannot read ${file}: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_PROPOSAL_BYTES)
    return { problem: `${file} is larger than ${MAX_PROPOSAL_BYTES} bytes` };
  const lines = text.trim().split("\n");
  if (lines.length < 2 || (lines[0] ?? "").replace(/^#+\s*/, "").trim() === "")
    return {
      problem: "the file holds the card title on its first line and the card text after it",
    };
  return { text };
}

/** Stores the proposal of the solver session `name` for `problem`; the exit code. */
function storeProposal(
  store: Store,
  deps: CliDeps,
  name: string,
  proposal: { problem: number; type: string; text: string },
): number {
  const { problem } = proposal;
  if (!store.eventsOfKind("retro.problem").some((e) => e.id === problem))
    return refuse(deps, `${problem} is not the id of a retro.problem event`);
  if (!store.eventExists("retro.solver-start", { problem, session: name }))
    return refuse(deps, `this session was not started for problem ${problem}`);
  if (store.eventExists("retro.card", { problem }))
    return refuse(deps, `problem ${problem} is closed`);
  const id = store.appendEvent("retro.proposal", { ...proposal, by: name });
  deps.out(`proposal ${id} is stored for problem ${problem}\n`);
  return EXIT_OK;
}

function propose(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { problem: { type: "string" }, file: { type: "string" }, type: { type: "string" } },
    ProposeFlags,
    z.tuple([z.literal("propose")]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const { problem, file, type } = parsed.value.flags;
  const read = proposalText(file);
  if ("problem" in read) return refuse(deps, read.problem);
  const opened = open(deps, "retro");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  try {
    const caller = callerOf(deps.env, opened.store);
    const session = caller.ok && caller.value.kind === "session" ? caller.value.from : null;
    const row = session === null ? null : opened.store.getSession(session);
    if (row === null || !/^retro:\d{4}-\d{2}-\d{2}-p\d+$/.test(row.name))
      return refuse(deps, "only a solver session of the retro may hand in a proposal");
    return opened.store.atomicallyNow(() =>
      storeProposal(opened.store, deps, row.name, { problem, type, text: read.text }),
    );
  } finally {
    opened.store.close();
  }
}

function retroLocal(args: readonly string[], deps: CliDeps): number | Promise<number> {
  if (args[0] === "solve") return retroSolveCommand(args, deps);
  if (args[0] === "measures" || args[0] === "patterns") return measures(args, deps, args[0]);
  if (args[0] === "finding") return finding(args, deps);
  if (args[0] === "propose") return propose(args, deps);
  return usage(deps, "expected measures, patterns, finding add or propose");
}

/** `devd retro measures|patterns|finding add`. */
export const retroCommand = viaHq("retro", retroLocal);
