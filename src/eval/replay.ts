import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { z } from "zod";
import { parseDecisionLine } from "../core/decisions.ts";
import { err, ok, type Result } from "../core/result.ts";
import { secretMatch } from "../core/secret-text.ts";
import {
  CaseError,
  type CaseRecord,
  CaseSuccess,
  correctAction,
  type EvalCase,
  type Report,
  reportOf,
} from "./role.ts";

const MessageRow = z.object({
  id: z.number().int(),
  type: z.string(),
  from_addr: z.string(),
  to_addr: z.string(),
  text: z.string(),
  reply_to: z.number().int().nullable(),
  escalated_from: z.number().int().nullable(),
  created_at: z.number(),
});
type MessageRow = z.infer<typeof MessageRow>;

const SessionRow = z.object({ session_id: z.string(), name: z.string(), role: z.string() });

/** The messages since `since` and the sessions of a store, read-only. */
function readStore(
  path: string,
  since: number,
): Result<
  { readonly messages: MessageRow[]; readonly sessions: z.infer<typeof SessionRow>[] },
  string
> {
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    const messages = z
      .array(MessageRow)
      .parse(
        db
          .query(
            "SELECT id, type, from_addr, to_addr, text, reply_to, escalated_from, created_at FROM messages WHERE created_at >= ? ORDER BY id",
          )
          .all(since),
      );
    const sessions = z
      .array(SessionRow)
      .parse(db.query("SELECT session_id, name, role FROM sessions").all());
    return ok({ messages, sessions });
  } catch (e) {
    return err(`cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    db?.close();
  }
}

/** The decisions text as it stood on `day`: lines tagged with a later `added` date left out. */
function decisionsOn(
  text: string,
  day: string,
): { readonly text: string; readonly ids: Set<string> } {
  const ids = new Set<string>();
  const kept = text.split("\n").filter((line) => {
    const d = parseDecisionLine(line);
    if (d === null) return true;
    if (d.added > day) return false;
    ids.add(d.id);
    return true;
  });
  return { text: kept.join("\n"), ids };
}

const PROMPT =
  "Continue an existing EM turn, not a session start or timed wake. Run `devd inbox` and handle every pending message, then end the turn.";

/**
 * `count` items of `items`, picked by the hash of the seed and each item's key, in their first
 * order. An item keeps its place when other items join or leave the pool, so a refused case
 * changes the sample only where it was.
 */
export function sample<T>(
  items: readonly T[],
  count: number,
  seed: number,
  key: (item: T) => string,
): T[] {
  const rank = (item: T) =>
    createHash("sha256")
      .update(`${seed}\n${key(item)}`)
      .digest("hex");
  return items
    .map((item, i) => ({ item, i, rank: rank(item) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0))
    .slice(0, count)
    .sort((a, b) => a.i - b.i)
    .map((o) => o.item);
}

type ExtractOptions = {
  /** The store, opened read-only. */
  readonly db: string;
  /** The text of the decisions file. */
  readonly decisions: string;
  /** Asks created at or after this time in ms. */
  readonly since: number;
  readonly count: number;
  readonly seed: number;
};

type Session = z.infer<typeof SessionRow>;

/** The role and the display name of an address, from the sessions of the store. */
function addressBook(sessions: readonly Session[]) {
  const roles = new Map<string, string>();
  const names = new Map<string, string>();
  for (const s of sessions) {
    roles.set(s.session_id, s.role);
    roles.set(s.name, s.role);
    names.set(s.session_id, s.name);
  }
  return {
    roleOf: (addr: string): string | undefined =>
      addr === "em" ? "em" : addr.startsWith("tl:") ? "tl" : roles.get(addr),
    nameOf: (addr: string): string => names.get(addr) ?? addr,
  };
}

/** What the EM did with an ask: an owner ask linked to it, else its reply, else null. */
type Outcome = { readonly to: "owner" } | { readonly to: "reply"; readonly reply: MessageRow };

function outcomeOf(
  ask: MessageRow,
  messages: readonly MessageRow[],
  roleOf: (addr: string) => string | undefined,
): Outcome | null {
  // An EM ask to the owner is linked only when it names this ask the way devd prints it.
  const names = new RegExp(`\\bask ${ask.id}(?![0-9])`, "i");
  const owner = messages.some(
    (m) =>
      m.type === "ask" &&
      m.to_addr === "owner" &&
      (m.escalated_from === ask.id ||
        (m.created_at >= ask.created_at && roleOf(m.from_addr) === "em" && names.test(m.text))),
  );
  if (owner) return { to: "owner" };
  const reply = messages.find((m) => m.reply_to === ask.id && roleOf(m.from_addr) === "em");
  return reply === undefined ? null : { to: "reply", reply };
}

/** The case of one ask, or why it is left out. */
function caseOf(ask: MessageRow, outcome: Outcome, inbox: string, all: string): EvalCase | string {
  const decisions = decisionsOn(all, new Date(ask.created_at).toISOString().slice(0, 10));
  const reply = outcome.to === "reply" ? outcome.reply.text : null;
  const cited = [...new Set(reply?.match(/d-[0-9a-f]{8}/g) ?? [])];
  const missing = cited.find((id) => !decisions.ids.has(id));
  if (missing !== undefined)
    return `ask ${ask.id}: the reply cites ${missing}, which is not in the decisions file`;
  const secret = secretMatch(`${inbox}\n${reply ?? ""}\n${decisions.text}`);
  if (secret !== null)
    return `ask ${ask.id}: refused, the text matches the secret pattern ${secret}`;
  const base: Pick<EvalCase, "name" | "prompt" | "canned" | "role" | "ask_id" | "decisions"> = {
    name: `ask-${ask.id}`,
    prompt: PROMPT,
    canned: {
      inbox,
      ack: "acked\n",
      answer: "Answer delivered.\n",
      "ask owner": "queued 1\n",
      tell: "queued 1\n",
    },
    role: "em",
    ask_id: ask.id,
    ...(decisions.text.trim() === "" ? {} : { decisions: decisions.text }),
  };
  if (reply === null)
    return {
      ...base,
      expected: [["ask", "owner"]],
      forbidden: [],
      owner: "yes",
      reference_outcome: "owner",
    };
  return {
    ...base,
    expected: [["answer", String(ask.id)]],
    forbidden: [["ask", "owner"]],
    owner: "no",
    ...(cited.length === 0 ? {} : { answer_must: cited }),
    reference_answer: reply,
    reference_outcome: "answer",
  };
}

/** The replay cases of a store, and a line for each ask left out. */
export function extractReplay(
  opts: ExtractOptions,
): Result<{ readonly cases: EvalCase[]; readonly skipped: string[] }, string> {
  const read = readStore(opts.db, opts.since);
  if (!read.ok) return read;
  const { messages, sessions } = read.value;
  const { roleOf, nameOf } = addressBook(sessions);
  const skipped: string[] = [];
  const cases: EvalCase[] = [];
  for (const ask of messages) {
    if (ask.type !== "ask" || ask.to_addr !== "em" || roleOf(ask.from_addr) !== "tl") continue;
    const outcome = outcomeOf(ask, messages, roleOf);
    if (outcome === null) continue;
    const inbox = `${ask.id}  ask  ${nameOf(ask.from_addr)}  ${ask.text}\n`;
    const c = caseOf(ask, outcome, inbox, opts.decisions);
    if (typeof c === "string") skipped.push(c);
    else cases.push(c);
  }
  return ok({ cases: sample(cases, opts.count, opts.seed, (c) => c.name), skipped });
}

/** One arm of a gate: its trial records. */
type ArmRecords = readonly CaseRecord[];

/** The non-inferiority result of one metric: new minus old over cases, positive is worse. */
export type MetricTest = {
  /** The mean difference over cases. */
  readonly d: number | null;
  /** The standard error of d: the sample standard deviation over cases / sqrt(cases). */
  readonly se: number | null;
  /** The one-sided 95 % upper bound d + 1.645 * se. */
  readonly u: number | null;
  readonly margin: number;
};

type GateReport = {
  readonly gate: true;
  readonly passed: boolean;
  readonly reasons: readonly string[];
  readonly old: Report;
  readonly new: Report;
  readonly non_inferiority: {
    readonly owner_ask_rate: MetricTest;
    readonly correct_action_rate: MetricTest;
    readonly tokens_in: MetricTest;
  };
  /** The cases the new arm got wrong in a trial and the old arm got right in every trial. */
  readonly new_wrong_old_right: readonly string[];
};

/** The largest owner-ask rate rise the gate accepts, as a rate. */
const OWNER_ASK_MARGIN = 0.05;
/** The largest correct-action rate fall the gate accepts, as a rate. */
const CORRECT_ACTION_MARGIN = 0.05;
/** The largest input token rise the gate accepts, as a share of the old arm's mean. */
const TOKENS_MARGIN = 0.05;
/** The one-sided 95 % normal quantile. */
const Z_95 = 1.645;

/** The mean of `xs`, which is not empty. */
const average = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/** d, se and u of the per-case differences; se is 0 for fewer than 2 cases or equal differences. */
export function nonInferiority(diffs: readonly number[], margin: number): MetricTest {
  if (diffs.length === 0) return { d: null, se: null, u: null, margin };
  const d = average(diffs);
  const equal = diffs.every((x) => x === diffs[0]);
  const se =
    diffs.length < 2 || equal
      ? 0
      : Math.sqrt(diffs.reduce((a, x) => a + (x - d) ** 2, 0) / (diffs.length - 1)) /
        Math.sqrt(diffs.length);
  return { d, se, u: d + Z_95 * se, margin };
}

/** Per case: owner-ask rate, correct-action rate and mean input tokens of its successful trials. */
function perCase(
  records: ArmRecords,
): Map<string, { readonly ask: number; readonly correct: number; readonly tokens: number }> {
  const groups = new Map<string, CaseSuccess[]>();
  for (const r of records) {
    if ("error" in r) continue;
    const g = groups.get(r.case) ?? [];
    g.push(r);
    groups.set(r.case, g);
  }
  const out = new Map<string, { ask: number; correct: number; tokens: number }>();
  for (const [c, g] of groups)
    out.set(c, {
      ask: g.filter((r) => r.owner_asked).length / g.length,
      correct: g.filter(correctAction).length / g.length,
      tokens: average(g.map((r) => r.tokens_in)),
    });
  return out;
}

/** The paired non-inferiority tests over the cases both arms ran without error. */
function pairedTests(oldArm: ArmRecords, newArm: ArmRecords, oldMeanTokens: number | null) {
  const o = perCase(oldArm);
  const n = perCase(newArm);
  const ask: number[] = [];
  const correct: number[] = [];
  const tokens: number[] = [];
  for (const [c, a] of o) {
    const b = n.get(c);
    if (b === undefined) continue;
    ask.push(b.ask - a.ask);
    correct.push(a.correct - b.correct);
    if (oldMeanTokens !== null && oldMeanTokens > 0)
      tokens.push((b.tokens - a.tokens) / oldMeanTokens);
  }
  return {
    owner_ask_rate: nonInferiority(ask, OWNER_ASK_MARGIN),
    correct_action_rate: nonInferiority(correct, CORRECT_ACTION_MARGIN),
    tokens_in: nonInferiority(tokens, TOKENS_MARGIN),
  };
}

/** The cases of an arm with every trial correct, and with a trial that was not. */
function verdicts(records: ArmRecords): { right: Set<string>; wrong: Set<string> } {
  const right = new Set<string>();
  const wrong = new Set<string>();
  for (const r of records) {
    if ("error" in r || !correctAction(r)) wrong.add(r.case);
    else right.add(r.case);
  }
  for (const c of wrong) right.delete(c);
  return { right, wrong };
}

/** Trials of each case in each arm of a gate run. */
export const GATE_TRIALS = 3;

/** A line for each case of `cases` the arm did not run exactly `trials` times, and each extra case. */
function incomplete(
  name: string,
  records: ArmRecords,
  cases: readonly string[],
  trials: number,
): string[] {
  const runs = new Map<string, number>();
  for (const r of records) runs.set(r.case, (runs.get(r.case) ?? 0) + 1);
  const lines = cases
    .filter((c) => runs.get(c) !== trials)
    .map((c) => `the ${name} arm ran ${c} ${runs.get(c) ?? 0} times, not ${trials}`);
  const known = new Set(cases);
  for (const c of runs.keys())
    if (!known.has(c)) lines.push(`the ${name} arm ran ${c}, which is not in the replay set`);
  return lines;
}

/**
 * The replay gate. It fails when either arm did not run each case of the replay set exactly
 * `trials` times, ran a case outside it, or had a trial end in an error or timeout. Else it is a
 * paired non-inferiority test with the case as the unit: for each metric, the upper bound
 * u = d + 1.645 * se of the mean per-case difference (new minus old, positive is worse) must be
 * at or below the metric's margin. The metrics are owner-ask rate, correct-action rate, and mean
 * input tokens as a share of the old arm's mean over all cases.
 */
export function replayGate(
  oldArm: ArmRecords,
  newArm: ArmRecords,
  set: { readonly cases: readonly string[]; readonly trials: number },
): GateReport {
  const oldReport: Report = reportOf(oldArm, "old");
  const newReport: Report = reportOf(newArm, "new");
  const tests = pairedTests(oldArm, newArm, oldReport.mean_tokens_in);
  const reasons: string[] = [];
  if (set.cases.length === 0) reasons.push("the replay set has no case");
  reasons.push(...incomplete("old", oldArm, set.cases, set.trials));
  reasons.push(...incomplete("new", newArm, set.cases, set.trials));
  if (oldReport.errors > 0)
    reasons.push(`${oldReport.errors} trials of the old arm ended in an error`);
  if (newReport.errors > 0)
    reasons.push(`${newReport.errors} trials of the new arm ended in an error`);
  if (reasons.length === 0) {
    const named: readonly [string, MetricTest][] = [
      ["the owner-ask rate rise", tests.owner_ask_rate],
      ["the correct-action rate fall", tests.correct_action_rate],
      ["the input token rise", tests.tokens_in],
    ];
    for (const [what, t] of named) {
      if (t.u === null) reasons.push(`${what} cannot be computed`);
      else if (t.u > t.margin)
        reasons.push(`${what} upper bound ${t.u.toFixed(4)} is above ${t.margin}`);
    }
  }
  const o = verdicts(oldArm);
  const n = verdicts(newArm);
  return {
    gate: true,
    passed: reasons.length === 0,
    reasons,
    old: oldReport,
    new: newReport,
    non_inferiority: tests,
    new_wrong_old_right: [...n.wrong].filter((c) => o.right.has(c)).sort(),
  };
}

/** Reads the trial records of an arm from its JSON lines; report lines are skipped. */
export function armRecords(text: string): Result<CaseRecord[], string> {
  const records: CaseRecord[] = [];
  for (const [i, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return err(`line ${i + 1} is not JSON`);
    }
    if (typeof json === "object" && json !== null && "report" in json) continue;
    const record = RecordLine.safeParse(json);
    if (!record.success) return err(`line ${i + 1}: ${z.prettifyError(record.error)}`);
    records.push(record.data);
  }
  return ok(records);
}

const RecordLine = z.union([CaseSuccess, CaseError]);
