import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { parseDecided, touchListOf } from "../core/card-sections.ts";
import { decisionsForRole } from "../core/decisions.ts";
import { type RunDeps, run } from "../core/run.ts";
import { secretMatch } from "../core/secret-text.ts";
import type { MessageRow, SessionRow, Store } from "../core/store.ts";
import { scopeMatches } from "../gates/review/lineage.ts";
import { checkoutWithPatch, type WorkerBranch, type WorkerVerifyOutput } from "./block-branch.ts";

/**
 * A block is a `session-ask` from an Engineer or verifier session to a `tl:<project>` address.
 * The store's own message kind and the session row say so; the text of the block is never read
 * to choose a path.
 */
export const BLOCK_DIR = ".devd-block";

/** The labels that start a part of the block where the worker states what it prefers. */
const LABELS =
  /\b(?:Proposal:|Proposed:|Options:|Recommendation:|I propose|I suggest|May I|Please approve|Decision needed:)/gi;
/** Where a cut part ends, if it ends before the end of the text. */
const PART_END = /\s\/\s(?:Cause|Tried):/;

/**
 * Cuts each part that starts at a fixed label, up to the next ` / Cause:`, ` / Tried:` or the end.
 * `kept` is the rest; `preferred` holds the cut parts. A preference that the worker writes as a
 * plain statement with no label stays in `kept`: code cannot find it.
 */
export function cutPreferred(text: string): { kept: string; preferred: string[] } {
  const preferred: string[] = [];
  let kept = "";
  let at = 0;
  for (const m of text.matchAll(LABELS)) {
    if (m.index < at) continue;
    const rest = text.slice(m.index);
    const end = PART_END.exec(rest);
    const stop = end === null ? text.length : m.index + end.index;
    kept += text.slice(at, m.index);
    preferred.push(text.slice(m.index, stop).trim());
    at = stop;
  }
  kept += text.slice(at);
  return { kept: kept.replace(/[ \t]+$/gm, "").trim(), preferred };
}

/** One item of the decider's input, as it was when the block was asked. */
type InputItem = {
  readonly key: string;
  /** The path inside `BLOCK_DIR`. */
  readonly file: string;
  readonly status: "ok" | "missing";
  /** The text of an `ok` item; the reason of a `missing` one. */
  readonly text: string;
};

export type BlockInput = {
  readonly ask: number;
  readonly from: string;
  readonly to: string;
  readonly at: number;
  readonly card: string | null;
  readonly project: string;
  readonly role: "engineer" | "verifier";
  /** The `launch_model` of the worker session, or null when none is stored. */
  readonly workerModel: string | null;
  readonly preferred: readonly string[];
  readonly items: readonly InputItem[];
  readonly repo: string | null;
  readonly headCommit: string | null;
  readonly baseCommit: string | null;
  /** The commit the checkout is made at: the head, else the base, else null. */
  readonly checkoutCommit: string | null;
  /** The diff of the worker worktree that the checkout applies at `checkoutCommit`; null: none. */
  readonly checkoutPatch?: string | null;
  /** True when the branch diff is missing. */
  readonly noDiff: boolean;
  /** The files the branch changes. */
  readonly changedFiles: readonly string[];
  /** The file names and the lines of the failure items, for the check on a decision. */
  readonly failureText: string;
  /** The block text with the preferred parts cut out. */
  readonly blockText: string;
  /** The text of every item, in order: what is stored. */
  readonly text: string;
  readonly hash: string;
};

export type BlockDeps = {
  readonly store: Store;
  readonly projects: Readonly<Record<string, { readonly repo: string }>>;
  /** The standing decisions text, or null when the file cannot be read. */
  readonly decisions: string | null;
  readonly run: RunDeps;
};

const ok = (key: string, file: string, text: string): InputItem => ({
  key,
  file,
  status: "ok",
  text,
});
const missing = (key: string, file: string, reason: string): InputItem => ({
  key,
  file,
  status: "missing",
  text: reason,
});

/** An item whose text looks like a secret is not sent. */
function safe(item: InputItem, changedFiles: readonly string[]): InputItem {
  if (item.status !== "ok" || secretMatch(item.text) === null) return item;
  const base = "withheld: the text looks like a secret";
  // An ok diff item means the checkout of the decider holds the change.
  return missing(
    item.key,
    item.file,
    item.key === "diff"
      ? `${base}. The checkout has the diff applied; read the change there. Changed files: ${changedFiles.length === 0 ? "(none)" : changedFiles.join(", ")}`
      : base,
  );
}

/** An open proposal of card text: the full text that the Engineer proposes, and the text of the card now. */
export type ProposalInput = {
  readonly body: string;
  readonly current: string | null;
};

/** The blocks to replay: the `session-ask` messages to a lead since `since`, newest limit of them. */
export function blockAsks(
  store: Store,
  o: { readonly since: number; readonly ids?: readonly number[]; readonly limit?: number },
): MessageRow[] {
  const all = store.sessionAsksToLeads(o.since).filter((m) => {
    if (o.ids !== undefined && o.ids.length > 0 && !o.ids.includes(m.id)) return false;
    const from = store.getSession(m.from_addr);
    return from !== null && from.role === "engineer";
  });
  return o.limit === undefined ? all : all.slice(-o.limit);
}

async function git(repo: string, args: readonly string[], deps: RunDeps): Promise<string | null> {
  const res = await run(
    { cmd: "git", args: ["-C", repo, ...args], purpose: "block replay: git", timeoutMs: 60_000 },
    deps,
  );
  return res.ok && res.value.exitCode === 0 ? res.value.stdout : null;
}

const hasCommit = async (repo: string, commit: string, deps: RunDeps): Promise<boolean> =>
  (await git(repo, ["cat-file", "-e", `${commit}^{commit}`], deps)) !== null;

/** The latest PASS draft of the card's text review stored at or before `at`. */
function passDraft(store: Store, card: string, at: number): string | null {
  const rows = store
    .specReviewsForCard(card)
    .filter((r) => r.verdict === "PASS" && r.at <= at && r.draft !== null);
  return rows.at(-1)?.draft ?? null;
}

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]`;

/** The failure lines of the card stored before the ask, newest last. */
function failureLines(store: Store, card: string, at: number): string[] {
  const lines: string[] = [];
  for (const e of store.cardEventsOfKind(card, "verify.failed", "command.failed", "ship.refused")) {
    if (e.at > at) continue;
    const d = e.data;
    const why = [d.reason, d.detail, d.error, d.command, d.cause].find(
      (v): v is string => typeof v === "string" && v !== "",
    );
    lines.push(`${new Date(e.at).toISOString()} ${e.kind}: ${clip(why ?? JSON.stringify(d), 400)}`);
  }
  return lines.slice(-20);
}

const DecisionView = z.looseObject({ next_step: z.string(), why: z.string() });

/** An earlier decision in short: what the decider chose and why; the input it read is left out. */
function decisionLine(data: Record<string, unknown>): string {
  const a = DecisionView.safeParse(data.answer);
  if (data.mode !== "decider" || !a.success) return JSON.stringify(data);
  return JSON.stringify({ outcome: data.outcome, next_step: a.data.next_step, why: a.data.why });
}

/** Earlier asks of the card with the lead's replies, and earlier decisions that were not replays. */
function earlierText(store: Store, card: string, ask: MessageRow): string {
  const parts: string[] = [];
  for (const m of store.cardAsksBefore(card, ask.id)) {
    if (m.created_at > ask.created_at) continue;
    const answers = store.answersTo(m.id).filter((a) => a.created_at <= ask.created_at);
    parts.push(
      `ask #${m.id} from ${m.from_addr} to ${m.to_addr}:\n${cutPreferred(m.text).kept}\n${
        answers.length === 0
          ? "(no reply before this ask)"
          : answers.map((a) => `reply #${a.id} from ${a.from_addr}:\n${a.text}`).join("\n")
      }`,
    );
  }
  for (const e of store.cardEventsOfKind(card, "block.decision")) {
    if (e.at > ask.created_at || e.data.mode === "replay" || e.data.mode === "shadow") continue;
    parts.push(`decision at ${new Date(e.at).toISOString()}: ${decisionLine(e.data)}`);
  }
  return parts.join("\n\n");
}

/** True when the card text names `file`: in its text, or in a Decided scope or file list. */
function sharesFile(cardText: string, file: string): boolean {
  if (cardText.includes(file)) return true;
  const decided = parseDecided(cardText);
  const scopes = decided.ok ? decided.value.map((d) => d.scope) : [];
  return [...scopes, ...touchListOf(cardText)].some((scope) => scopeMatches(scope, file));
}

/** Cards that had a session at the time of the ask, other than `card`. */
function otherCards(store: Store, card: string, project: string, at: number): string[] {
  const seen = new Set<string>();
  for (const s of store.listSessions()) {
    if (s.card_id === null || s.card_id === card || s.project !== project) continue;
    if (s.started_at > at) continue;
    if (s.final_usage_at !== null && s.final_usage_at < at) continue;
    seen.add(s.card_id);
  }
  return [...seen].sort();
}

/**
 * Collects the items of one block as they were at the time of the ask. An item that the store or
 * the clone does not hold is `missing` with the reason; nothing is filled from a later state, but
 * the standing decisions, which exist only as the current file.
 */
export async function collectBlockInput(
  deps: BlockDeps,
  ask: MessageRow,
  worker?: WorkerBranch,
  verifyOutput?: WorkerVerifyOutput,
  proposal?: ProposalInput,
): Promise<BlockInput | { readonly skip: string }> {
  const { store } = deps;
  const session: SessionRow | null = store.getSession(ask.from_addr);
  if (session === null || session.role !== "engineer")
    return { skip: "the sender is not an Engineer or verifier session" };
  const project = ask.to_addr.slice("tl:".length);
  const card = ask.card_id ?? session.card_id;
  const cut = cutPreferred(ask.text);
  // A proposal is read against the card text of now; the ask holds only a diff of it.
  const draft =
    proposal !== undefined
      ? proposal.current
      : card === null
        ? null
        : passDraft(store, card, ask.created_at);
  const repo = deps.projects[project]?.repo ?? null;
  const branch = await branchItems(deps, {
    card,
    repo,
    project,
    at: ask.created_at,
    worker,
    verifyOutput,
  });
  const items: InputItem[] = [
    ok("block", "block.txt", cut.kept === "" ? "(the block has no text)" : cut.kept),
    draft !== null
      ? ok("card", "card.md", draft)
      : missing(
          "card",
          "card.md",
          proposal !== undefined
            ? "the current card text cannot be read"
            : "no PASS draft of the text review at the time of the ask",
        ),
    ...(proposal === undefined ? [] : [ok("proposed", "proposed.md", proposal.body)]),
    ...branch.items,
    ...recordItems(deps, card, ask),
    ...(await otherItems(deps, card, project, ask.created_at, branch.changedFiles)),
  ];
  const final = items.map((i) => safe(i, branch.changedFiles));
  const text = final.map((i) => `## ${i.key} (${i.file}, ${i.status})\n${i.text}`).join("\n\n");
  return {
    ask: ask.id,
    from: ask.from_addr,
    to: ask.to_addr,
    at: ask.created_at,
    card,
    project,
    role: session.verifier === true ? "verifier" : "engineer",
    workerModel: session.launch_model ?? null,
    preferred: cut.preferred,
    items: final,
    repo,
    headCommit: branch.headCommit,
    baseCommit: branch.baseCommit,
    checkoutCommit: branch.checkoutCommit,
    checkoutPatch: branch.checkoutPatch,
    noDiff: final.find((i) => i.key === "diff")?.status !== "ok",
    changedFiles: branch.changedFiles,
    failureText: final.find((i) => i.key === "failures" && i.status === "ok")?.text ?? "",
    blockText: cut.kept,
    text,
    hash: createHash("sha256").update(text).digest("hex"),
  };
}

const VerifyHead = z.looseObject({ head_commit: z.string().min(1) });

type Branch = {
  readonly items: InputItem[];
  readonly headCommit: string | null;
  readonly baseCommit: string | null;
  readonly checkoutCommit: string | null;
  readonly checkoutPatch: string | null;
  readonly changedFiles: string[];
};

/** The most characters of the verify output that the fact keeps whole. */
const OUTPUT_MAX = 60_000;
const OUTPUT_HEAD = 10_000;
const OUTPUT_TAIL = 50_000;

/** The output of the last failed verify of the card, cut to its first and last part when long. */
function verifyOutputItem(
  verify: { readonly passed: boolean; readonly verified_at: number } | null,
  output: WorkerVerifyOutput | undefined,
): InputItem {
  const key = "verify output";
  const file = "verify-output.txt";
  if (output === undefined) return missing(key, file, "the saved output was not read");
  if (output.status === "missing") return missing(key, file, output.reason);
  // A failed verify stores no row, so the last row can be an older pass: the newer output wins.
  if (verify?.passed === true && verify.verified_at >= output.at) {
    // An output time known to the second only cannot be ordered against a pass of the same second: an older marker has the second only.
    // The output is then not used, and the reason says so: it may be the output of that pass.
    const unsure = !output.exact && verify.verified_at < output.at + 1000;
    return missing(
      key,
      file,
      unsure
        ? "the last verify before the ask passed in the same second as the saved output, and the time of the output is known to the second only, so it may be the output of that pass"
        : "the last verify before the ask passed",
    );
  }
  const t = output.text;
  if (t.length <= OUTPUT_MAX) return ok(key, file, t);
  const cut = t.length - OUTPUT_HEAD - OUTPUT_TAIL;
  return ok(
    key,
    file,
    `${t.slice(0, OUTPUT_HEAD)}\n[cut: ${cut} characters in the middle]\n${t.slice(t.length - OUTPUT_TAIL)}`,
  );
}

/** The verify record and the branch diff of the card at the time of the ask. */
async function branchItems(
  deps: BlockDeps,
  w: {
    card: string | null;
    repo: string | null;
    project: string;
    at: number;
    worker?: WorkerBranch | undefined;
    verifyOutput?: WorkerVerifyOutput | undefined;
  },
): Promise<Branch> {
  const verify = w.card === null ? null : deps.store.latestVerificationAnyStageBy(w.card, w.at);
  const headCommit = VerifyHead.safeParse(verify?.result).data?.head_commit ?? null;
  const baseCommit = verify?.base_commit ?? null;
  const items: InputItem[] = [
    verify === null
      ? missing("verify", "verify.txt", "no verify record at the time of the ask")
      : ok(
          "verify",
          "verify.txt",
          `head: ${headCommit ?? "(unknown)"}\nbase: ${baseCommit}\ntree: ${verify.tree_id}\npassed: ${verify.passed}\nat: ${new Date(verify.verified_at).toISOString()}`,
        ),
    verifyOutputItem(verify, w.verifyOutput),
  ];
  const none = (reason: string): Branch => ({
    items: [...items, missing("diff", "diff.patch", reason)],
    headCommit,
    baseCommit,
    checkoutCommit: null,
    checkoutPatch: null,
    changedFiles: [],
  });
  const { repo } = w;
  if (repo === null) return none(`no repo is set for project ${w.project}`);
  if (w.worker !== undefined) return workerBranch(deps, items, repo, w.worker, verify);
  if (baseCommit === null || headCommit === null)
    return none("no head and base commit: no verify record");
  const baseThere = await hasCommit(repo, baseCommit, deps.run);
  if (!(await hasCommit(repo, headCommit, deps.run))) {
    const reason = `the head commit ${headCommit} is not in the repo`;
    return { ...none(reason), checkoutCommit: baseThere ? baseCommit : null };
  }
  const diff = await git(repo, ["diff", baseCommit, headCommit], deps.run);
  const names = await git(repo, ["diff", "--name-only", baseCommit, headCommit], deps.run);
  return {
    items: [
      ...items,
      diff === null
        ? missing("diff", "diff.patch", "git could not make the branch diff")
        : ok("diff", "diff.patch", clip(diff, 200_000)),
    ],
    headCommit,
    baseCommit,
    checkoutCommit: headCommit,
    checkoutPatch: null,
    changedFiles: (names ?? "").split("\n").filter((l) => l !== ""),
  };
}

/**
 * The branch of a new block, read from the worker worktree. The merge base must be on HQ and the
 * diff must apply to a checkout at it; otherwise the `diff` item is `missing` with the reason, and
 * the checkout is the base commit of the last verify when HQ holds it.
 */
async function workerBranch(
  deps: BlockDeps,
  items: InputItem[],
  repo: string,
  worker: WorkerBranch,
  verify: { readonly base_commit: string } | null,
): Promise<Branch> {
  const fallback = verify !== null && (await hasCommit(repo, verify.base_commit, deps.run));
  const none = (reason: string, head: string | null): Branch => ({
    items: [...items, missing("diff", "diff.patch", reason)],
    headCommit: head,
    baseCommit: verify?.base_commit ?? null,
    checkoutCommit: fallback ? (verify?.base_commit ?? null) : null,
    checkoutPatch: null,
    changedFiles: [],
  });
  if (worker.status === "missing") return none(worker.reason, null);
  if (!(await hasCommit(repo, worker.mergeBase, deps.run)))
    return none(`the merge base ${worker.mergeBase} is not in the repo on HQ`, worker.head);
  const made = await checkoutWithPatch(repo, worker.mergeBase, worker.diff, deps.run);
  if (!made.ok) return none(made.error, worker.head);
  made.value.remove();
  const untracked =
    worker.untracked.length === 0
      ? []
      : [ok("untracked", "untracked.txt", worker.untracked.join("\n"))];
  return {
    items: [...items, ok("diff", "diff.patch", clip(worker.diff, 200_000)), ...untracked],
    headCommit: worker.head,
    baseCommit: worker.mergeBase,
    checkoutCommit: worker.mergeBase,
    checkoutPatch: worker.diff,
    changedFiles: [...worker.changedFiles, ...worker.untracked],
  };
}

/** The failure lines, the standing decisions and the earlier asks of the block. */
function recordItems(deps: BlockDeps, card: string | null, ask: MessageRow): InputItem[] {
  const failures = card === null ? [] : failureLines(deps.store, card, ask.created_at);
  const earlier = card === null ? "" : earlierText(deps.store, card, ask);
  return [
    failures.length === 0
      ? missing("failures", "failures.txt", "no stored failure line of the card before the ask")
      : ok("failures", "failures.txt", failures.join("\n")),
    deps.decisions === null
      ? missing("decisions", "decisions.md", "the decisions file cannot be read")
      : ok(
          "decisions",
          "decisions.md",
          `Only the current file exists, so these are the standing decisions of today, not of the time of the ask.\n\n${decisionsForRole(deps.decisions, "tl")}`,
        ),
    earlier === ""
      ? missing("earlier", "earlier.txt", "no earlier ask, reply or decision of the card")
      : ok("earlier", "earlier.txt", earlier),
  ];
}

/** The texts of the other open cards, with the files each shares with the card of the block. */
async function otherItems(
  deps: BlockDeps,
  card: string | null,
  project: string,
  at: number,
  changedFiles: readonly string[],
): Promise<InputItem[]> {
  if (card === null) return [];
  return otherCards(deps.store, card, project, at).map((other) => {
    const text = passDraft(deps.store, other, at);
    if (text === null)
      return missing(
        `card ${other}`,
        `cards/${other}.md`,
        "no PASS draft of its text review at the time",
      );
    const shared = changedFiles.filter((f) => sharesFile(text, f));
    return ok(
      `card ${other}`,
      `cards/${other}.md`,
      `Files shared with the block's card: ${shared.length === 0 ? "none" : shared.join(", ")}\n\n${text}`,
    );
  });
}

/** Writes the items as files under `BLOCK_DIR` of `dir`, and an index that lists each item. */
export function writeInputFiles(dir: string, input: BlockInput): void {
  const base = join(dir, BLOCK_DIR);
  const index: string[] = [];
  for (const i of input.items) {
    const path = join(base, i.file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, i.status === "ok" ? `${i.text}\n` : `MISSING: ${i.text}\n`);
    index.push(`${i.status === "ok" ? "present" : "MISSING"}  ${BLOCK_DIR}/${i.file}  (${i.key})`);
  }
  writeFileSync(join(base, "index.txt"), `${index.join("\n")}\n`);
}
