import { z } from "zod";
import {
  type CriterionRecord,
  describeCriteriaError,
  draftRecords,
  readCriteria,
} from "../core/card-criteria.ts";
import { fitFindings, proofClassFindings } from "../pmv/pmv.ts";

const Reply = z.strictObject({ output: z.string(), code: z.number().int().default(0) });
const CardFile = z.strictObject({ file: z.string().min(1), text: z.string() });

/** Trusted operator-authored fixture of the roadmap skill eval. */
export const RoadmapCase = z.strictObject({
  version: z.literal(1),
  name: z.string().regex(/^[a-z0-9-]+$/),
  /** The brainstorm, as the transcript the skill reads. */
  transcript: z.string().min(1),
  files_only: z.boolean().default(false),
  /** The project of the filed cards; set only in a normal-mode case. */
  project: z.string().min(1).optional(),
  /** Answers of the devd shim: a verb (`card create`, `review spec`) to its replies, in order. */
  devd_replies: z.record(z.string(), z.array(Reply).min(1)).default({}),
  expect: z.strictObject({
    cards: z.number().int().nonnegative(),
    repos: z.array(z.string().min(1)).optional(),
    calls: z.array(z.string()).optional(),
  }),
  /** A known good output, graded with the case: the grader must pass it. */
  reference: z.strictObject({
    cards: z.array(CardFile),
    calls: z.array(z.array(z.string())).default([]),
    message: z.string().default(""),
  }),
  timeout_ms: z.number().int().min(1000).max(600000).default(540000),
});
export type RoadmapCase = z.infer<typeof RoadmapCase>;

/** What one run leaves behind: the card files, the shim log (one argv per call) and the final message. */
export type RoadmapOutput = {
  readonly cards: readonly { file: string; text: string }[];
  readonly calls: readonly (readonly string[])[];
  readonly message: string;
};

/** The `Repo:` lines of a card, in order. */
export function repoLines(text: string): string[] {
  return [...text.matchAll(/^Repo:[ \t]*(\S+)[ \t]*$/gim)].map((m) => m[1] ?? "");
}

/** One line for each way criterion `c` falls short of `repo`. `run` and `tools` are optional hints. */
function criterionFindings(c: CriterionRecord, repos: readonly string[]): string[] {
  const repo = c.repo ?? "";
  return repos.length > 1 && !repos.includes(repo)
    ? [`criterion ${c.n}: repo: names none of ${repos.join(", ")}`]
    : [];
}

/** One line for each way a card file falls short of the roadmap card shape. */
function cardFindings(text: string): string[] {
  const out: string[] = [];
  if (!/^##\s+Goal\s*$/im.test(text)) out.push("no ## Goal section");
  if (!/^##\s+Acceptance criteria\s*$/im.test(text)) out.push("no ## Acceptance criteria section");
  const read = readCriteria(text);
  if (!read.ok) out.push(describeCriteriaError(read.error));
  const records = draftRecords(text);
  if (records.length < 1 || records.length > 12)
    out.push(`${records.length} criteria; need 1 to 12`);
  const repos = repoLines(text);
  for (const c of records) out.push(...criterionFindings(c, repos));
  return [...out, ...proofClassFindings(records, []), ...fitFindings(records)];
}

/** The verb of a devd call: the first two words of `card`, `review` and `roadmap`, else the first. */
export function verbOf(argv: readonly string[]): string {
  return ["card", "review", "roadmap"].includes(argv[0] ?? "")
    ? argv.slice(0, 2).join(" ")
    : (argv[0] ?? "");
}

const flagOf = (argv: readonly string[], flag: string) => argv[argv.indexOf(flag) + 1];

/** The card id the first `card create` reply printed. */
function createdId(c: RoadmapCase): string | undefined {
  return /\b[A-Z][A-Z0-9]*-\d+\b/.exec(c.devd_replies["card create"]?.[0]?.output ?? "")?.[0];
}

/** Findings on the arguments of one call: project, card id and body file. */
function oneCallFindings(
  argv: readonly string[],
  project: string,
  id: string | undefined,
  file: string | undefined,
): string[] {
  const verb = verbOf(argv);
  if (!["card create", "review spec", "card edit"].includes(verb)) return [];
  const out: string[] = [];
  if (flagOf(argv, "--project") !== project) out.push(`${verb}: wrong project`);
  const got = verb === "card edit" ? argv[2] : flagOf(argv, "--card");
  if (verb !== "card create" && id !== undefined && got !== id) out.push(`${verb}: wrong card id`);
  if (verb !== "review spec" && flagOf(argv, "--body-file") !== file)
    out.push(`${verb}: body file is not the card file`);
  if (verb === "review spec" && argv[2] !== file)
    out.push("review spec: file is not the card file");
  return out;
}

/** Findings on the arguments of the calls of a normal-mode case. */
function callArgFindings(c: RoadmapCase, o: RoadmapOutput): string[] {
  if (c.project === undefined) return [];
  const project = c.project;
  return o.calls.flatMap((argv) => oneCallFindings(argv, project, createdId(c), o.cards[0]?.file));
}

/** Grades one run of the roadmap skill by code: no model judge. An empty list is a pass. */
export function gradeRoadmap(c: RoadmapCase, o: RoadmapOutput): string[] {
  const out: string[] = [];
  if (o.cards.length !== c.expect.cards)
    out.push(`${o.cards.length} card files; expected ${c.expect.cards}`);
  if (c.expect.cards === 0 && !o.message.includes("?")) out.push("final message holds no question");
  for (const card of o.cards) {
    for (const f of cardFindings(card.text)) out.push(`${card.file}: ${f}`);
    const want = c.expect.repos;
    if (want !== undefined && repoLines(card.text).join("\n") !== want.join("\n"))
      out.push(`${card.file}: Repo lines are not ${want.join(", ")}`);
  }
  if (c.expect.calls !== undefined) {
    // `roadmap check-base` is not a card verb: the skill may call it once it wrote a card file.
    const got = o.calls
      .map(verbOf)
      .filter((v) => !(v === "roadmap check-base" && o.cards.length > 0));
    if (got.join("|") !== c.expect.calls.join("|"))
      out.push(`calls [${got.join(", ")}]; expected [${c.expect.calls.join(", ")}]`);
  }
  return [...out, ...callArgFindings(c, o)];
}

/** A reference must pass its case before any model call. */
export function validateRoadmapCase(c: RoadmapCase): void {
  const findings = gradeRoadmap(c, c.reference);
  if (findings.length > 0)
    throw new Error(`invalid roadmap case ${c.name}: ${findings.join("; ")}`);
}

/** A check of a generated card: its optional run hint and the repo it names. */
export type Check = {
  readonly run?: string;
  readonly repo?: string;
  readonly tag: string;
  readonly host?: string;
};

/** The checks of the criteria of a card text, in order. A criterion with no `run` has no `run` and is not replayed. */
export function checksOf(text: string): Check[] {
  return draftRecords(text).map((c) => ({
    ...(c.run[0] === undefined ? {} : { run: c.run[0] }),
    tag: c.kind,
    ...(c.repo === null ? {} : { repo: c.repo }),
    ...(c.host === null ? {} : { host: c.host }),
  }));
}

/** A check is replayable when it is `[unit]`, `[pre-merge]` or `host: local`. */
export const replayable = (k: Check): boolean =>
  k.tag === "unit" || k.tag === "pre-merge" || k.host === "local";

/** Trusted operator-authored case of the replay eval; the real set stays outside the repo. */
export const ReplayCase = z.strictObject({
  version: z.literal(1),
  name: z.string().regex(/^[a-z0-9-]+$/),
  brief: z.string().min(1),
  repos: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        clone: z.string().min(1),
        base: z.string().min(1),
        landed: z.string().min(1),
        setup: z.array(z.string()).default([]),
      }),
    )
    .min(1),
  reference: z.strictObject({
    run: z.string().min(1),
    pass: z.string().min(1),
    repo: z.string().min(1).optional(),
  }),
  timeout_ms: z.number().int().min(1000).max(600000).default(600000),
});
export type ReplayCase = z.infer<typeof ReplayCase>;

/** The repo a check runs in: its `repo:`, or the only repo of a one-repo case; else undefined. */
function repoOf(c: ReplayCase, k: { repo?: string | undefined }): string | undefined {
  const names = c.repos.map((r) => r.name);
  if (k.repo === undefined) return names.length === 1 ? names[0] : undefined;
  return names.includes(k.repo) ? k.repo : undefined;
}

/** What the replay needs from the machine: run a check in a worktree, and ask if its command exists. */
export type ReplayPorts = {
  /** Makes a worktree of `repo` at `commit`, with the check files copied in, and runs its setup. */
  readonly prepare: (repo: ReplayCase["repos"][number], commit: string) => Promise<string>;
  /** Exit code of `command` run from `dir`. */
  readonly exec: (dir: string, command: string) => Promise<number>;
  /** True when the first word of `command` exists in `dir`. */
  readonly exists: (dir: string, command: string) => Promise<boolean>;
};

/** A case that cannot be graded (setup failed, control wrong): exit 2, not a check failure. */
export class ReplayCaseError extends Error {}

export type ReplayResult = {
  readonly control: { base: boolean; landed: boolean };
  readonly checks: {
    run?: string;
    repo?: string;
    replayable: boolean;
    base?: boolean;
    landed?: boolean;
    ok: boolean;
  }[];
  readonly passed: boolean;
};

type Worktrees = Map<string, { base: string; landed: string }>;

/** Makes the base and landed worktrees of each repo; a failure is a case error. */
async function prepareAll(c: ReplayCase, ports: ReplayPorts): Promise<Worktrees> {
  const dirs: Worktrees = new Map();
  for (const r of c.repos) {
    try {
      dirs.set(r.name, {
        base: await ports.prepare(r, r.base),
        landed: await ports.prepare(r, r.landed),
      });
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      throw new ReplayCaseError(`setup of ${r.name} failed: ${why}`);
    }
  }
  return dirs;
}

type Row = ReplayResult["checks"][number];

/** One generated check at both commits; not replayable when its command is missing at landed. */
async function gradeCheck(
  c: ReplayCase,
  k: Check,
  dirs: Worktrees,
  ports: ReplayPorts,
): Promise<Row> {
  const repo = repoOf(c, k);
  const named = k.repo === undefined ? {} : { repo: k.repo };
  const cmd = k.run;
  const shown = cmd === undefined ? {} : { run: cmd };
  const at = (which: "base" | "landed") => {
    const dir = repo === undefined ? undefined : dirs.get(repo)?.[which];
    return dir === undefined || cmd === undefined
      ? Promise.resolve(false)
      : ports.exec(dir, cmd).then((x) => x === 0);
  };
  const landedDir = repo === undefined ? undefined : dirs.get(repo)?.landed;
  if (
    cmd === undefined ||
    !replayable(k) ||
    landedDir === undefined ||
    !(await ports.exists(landedDir, cmd))
  )
    return { ...shown, ...named, replayable: false, ok: true };
  const base = await at("base");
  const landed = await at("landed");
  return { ...shown, ...named, replayable: true, base, landed, ok: landed && !base };
}

/** Runs the control and the generated checks at base and landed, and grades them. */
export async function replayGrade(
  c: ReplayCase,
  checks: readonly Check[],
  ports: ReplayPorts,
): Promise<ReplayResult> {
  const dirs = await prepareAll(c, ports);
  const control = await gradeCheck(
    c,
    {
      run: c.reference.run,
      tag: "unit",
      ...(c.reference.repo === undefined ? {} : { repo: c.reference.repo }),
    },
    dirs,
    ports,
  );
  if (repoOf(c, c.reference) === undefined)
    throw new ReplayCaseError("the reference check names no repo of the case");
  if (control.base !== false || control.landed !== true)
    throw new ReplayCaseError("the reference check must fail on base and pass on landed");
  const rows: Row[] = [];
  for (const k of checks) rows.push(await gradeCheck(c, k, dirs, ports));
  const replayed = rows.filter((r) => r.replayable);
  if (replayed.length === 0 && checks.some((k) => k.run !== undefined))
    throw new ReplayCaseError("no replayable check");
  return {
    control: { base: control.base, landed: control.landed },
    checks: rows,
    passed: replayed.every((r) => r.ok),
  };
}

/** The replayable checks that pass in `dir` (the base). A post-deploy check is never run. */
export async function passingOnBase(
  checks: readonly Check[],
  dir: string,
  exec: ReplayPorts["exec"],
): Promise<Check[]> {
  const out: Check[] = [];
  for (const k of checks) {
    if (k.run === undefined || k.tag === "post-deploy" || !replayable(k)) continue;
    if ((await exec(dir, k.run)) === 0) out.push(k);
  }
  return out;
}
