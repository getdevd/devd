import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { systemClock } from "../core/clock.ts";
import { devdHome } from "../core/config.ts";
import { runSync, spawnDetached } from "../core/run.ts";
import type { Store } from "../core/store.ts";
import { GROOM_WRITER_TIMEOUT_MS, type GroomSeams } from "./groom-state.ts";

/** The run time limit (s) of a review unit and of a write unit. */
const REVIEW_MAX_S = 600;
const WRITE_MAX_S = GROOM_WRITER_TIMEOUT_MS / 1000;
/** A claim younger than this (ms) is never counted dead: systemd may not list the unit yet. */
export const CLAIM_GRACE_MS = 60_000;
/** The failed list queries in a row after which the owner is told once. */
const QUERY_STREAK = 10;
const SETENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type GroomPhase = "review" | "write";

/** What systemd says of a unit: `unknown` when the query timed out, failed or gave an odd answer. */
export type UnitState = "live" | "dead" | "unknown";

/** The calls that leave the tick process; a test gives fakes. */
export type GroomUnits = {
  readonly platform?: string;
  /** `detached`: each unit is a detached process (macOS), not a systemd unit. */
  readonly form?: "detached";
  /** Starts `systemd-run` with `args` and `env`; true when it exited 0. */
  readonly launch: (req: {
    readonly unit: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly cwd: string;
  }) => boolean;
  /** The count of live `devd-groom-*` units; null when the query failed or timed out. */
  readonly list: () => number | null;
  readonly active: (unit: string) => UnitState;
};

const QUERY_MS = 10_000;

/** The systemd calls, through `run` (`runSync`; a test gives a fake). */
export const systemdGroomUnits = (run: typeof runSync = runSync): GroomUnits => ({
  launch: (r) => {
    try {
      return (
        run(["systemd-run", ...r.args], { env: { ...r.env }, cwd: r.cwd, timeoutMs: QUERY_MS })
          .exitCode === 0
      );
    } catch {
      return false;
    }
  },
  list: () => {
    try {
      const res = run(
        [
          "systemctl",
          "--user",
          "list-units",
          "devd-groom-*",
          "--state=active,activating,reloading",
          "--plain",
          "--no-legend",
        ],
        { timeoutMs: QUERY_MS },
      );
      if (res.exitCode !== 0) return null;
      return res.stdout.split("\n").filter((l) => l.trim() !== "").length;
    } catch {
      return null;
    }
  },
  active: (unit) => {
    try {
      const res = run(["systemctl", "--user", "is-active", unit], { timeoutMs: QUERY_MS });
      const word = res.stdout.trim();
      if (["active", "activating", "reloading"].includes(word)) return "live";
      return res.exitCode !== null && ["inactive", "failed"].includes(word) ? "dead" : "unknown";
    } catch {
      return "unknown";
    }
  },
});

/** The real calls: `systemd-run` and `systemctl` through `runSync`, each with a 10 s timeout. */
export const realGroomUnits: GroomUnits = systemdGroomUnits();

/** The macOS form picks this platform; a test sets `DEVD_GROOM_PLATFORM` to force it. */
export const groomPlatform = (env: Readonly<Record<string, string | undefined>>): string =>
  env.DEVD_GROOM_PLATFORM ?? process.platform;

/** The unit calls of a platform: the detached form on `darwin`, `systemd-run` and `systemctl` otherwise. */
export const groomUnitsFor = (env: Readonly<Record<string, string | undefined>>): GroomUnits =>
  groomPlatform(env) === "darwin" ? detachedGroomUnits(env) : realGroomUnits;

/**
 * True when the groom can launch units: the seam is set, and either the machine runs systemd
 * (Linux) or the seam is the detached form.
 */
export const unitsReady = (units: GroomUnits | undefined): units is GroomUnits => {
  if (units === undefined) return false;
  if (units.form === "detached") return true;
  return (units.platform ?? process.platform) === "linux";
};

const PidFile = z.object({
  pid: z.number(),
  /** The start time of the process as `ps` prints it; tells it from a later process of the same pid. */
  started: z.string().min(1),
  at: z.number(),
  max_s: z.number(),
});
const MAX_ARG = "--property=RuntimeMaxSec=";

/** What the detached form needs from the host; a test gives fakes. */
export type DetachedSeams = {
  readonly spawn?: (
    cmd: readonly string[],
    o: { env: Record<string, string>; cwd: string },
  ) => { readonly pid: number; unref(): void };
  /** The start time of the process with this pid; null when there is none. */
  readonly startOf?: (pid: number) => string | null;
  /** True when a process group with this id has a member. */
  readonly groupAlive?: (pgid: number) => boolean;
  /** SIGKILLs the process group of the unit. */
  readonly killGroup?: (pgid: number) => void;
  readonly now?: () => number;
};

const psStart = (pid: number): string | null => {
  try {
    const res = runSync(["ps", "-o", "lstart=", "-p", String(pid)], { timeoutMs: QUERY_MS });
    const text = res.stdout.trim();
    return res.exitCode === 0 && text !== "" ? text : null;
  } catch {
    return null;
  }
};

const groupExists = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    // EPERM: the group exists but is not ours to signal.
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
};

/**
 * The macOS form: each unit is a detached process of `devd groom-exec <dir>`, the leader of a
 * process group of its own. Its pid, start time and launch time are in `<dir>/pid.json`. A unit
 * is live while its leader (same pid and start time), or, when the leader is gone, any member of
 * its group exists and it is inside its time limit. Over the limit, the whole group is killed; the unit is dead once the
 * group is gone, and unknown while it is not. A pid of another start time is not the unit.
 */
export function detachedGroomUnits(
  env: Readonly<Record<string, string | undefined>>,
  seams: DetachedSeams = {},
): GroomUnits {
  const spawn = seams.spawn ?? ((cmd, o) => spawnDetached(cmd, o));
  const startOf = seams.startOf ?? psStart;
  const groupAlive = seams.groupAlive ?? groupExists;
  const killGroup =
    seams.killGroup ??
    ((pgid: number) => {
      process.kill(-pgid, "SIGKILL");
    });
  const now = seams.now ?? (() => systemClock.now());
  const readPid = (dir: string): z.infer<typeof PidFile> | null => {
    try {
      return PidFile.parse(JSON.parse(readFileSync(join(dir, "pid.json"), "utf8")));
    } catch {
      return null;
    }
  };
  const stateOf = (dir: string): UnitState => {
    const rec = readPid(dir);
    if (rec === null) return "dead";
    // A leader of another start time is another process: our group cannot hold its pid.
    const present = () => {
      const leader = startOf(rec.pid);
      return leader === null ? groupAlive(rec.pid) : leader === rec.started;
    };
    if (!present()) return "dead";
    if (now() - rec.at <= rec.max_s * 1000) return "live";
    try {
      killGroup(rec.pid);
    } catch {
      // The group ended by itself.
    }
    return present() ? "unknown" : "dead";
  };
  return {
    platform: "darwin",
    form: "detached",
    launch: (r) => {
      const dir = r.args.at(-1) ?? "";
      const from = r.args.indexOf("devd");
      if (dir === "" || from < 0) return false;
      const max = r.args.find((a) => a.startsWith(MAX_ARG));
      try {
        const child = spawn(r.args.slice(from), { env: { ...r.env }, cwd: r.cwd });
        child.unref();
        const started = startOf(child.pid);
        if (started === null) {
          // Without its start time the unit could not be told from another process later.
          killGroup(child.pid);
          return false;
        }
        writeFileSync(
          join(dir, "pid.json"),
          JSON.stringify({
            pid: child.pid,
            started,
            at: now(),
            max_s: Number(max?.slice(MAX_ARG.length) ?? REVIEW_MAX_S),
          }),
        );
        return true;
      } catch {
        return false;
      }
    },
    list: () => {
      try {
        const root = join(devdHome(env), "groom");
        if (!existsSync(root)) return 0;
        return readdirSync(root).filter((name) => {
          const dir = join(root, name);
          return !existsSync(join(dir, "result.json")) && stateOf(dir) === "live";
        }).length;
      } catch {
        return null;
      }
    },
    active: (unit) => stateOf(groomDir(env, unit)),
  };
}

/** The name of the unit of one piece of work; the name is the dedupe. */
export function unitName(
  project: string,
  card: string,
  textSha: string,
  phase: GroomPhase,
  round: number,
): string {
  const key = `${project}:${card}:${textSha}:${phase}:${round}`;
  return `devd-groom-${createHash("sha256").update(key).digest("hex")}`;
}

export const groomDir = (env: Readonly<Record<string, string | undefined>>, unit: string): string =>
  join(devdHome(env), "groom", unit);

/** The time limit (s) of a unit; `DEVD_GROOM_RUNTIME_MAX_S` (a whole number of 1 or more) replaces both. */
export function runtimeMaxS(
  phase: GroomPhase,
  env: Readonly<Record<string, string | undefined>>,
): number {
  const set = env.DEVD_GROOM_RUNTIME_MAX_S;
  if (set !== undefined && /^\d+$/.test(set) && Number(set) >= 1) return Number(set);
  return phase === "review" ? REVIEW_MAX_S : WRITE_MAX_S;
}

const Usage = z.strictObject({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cost_usd: z.number(),
});
const Kinds = z.strictObject({ twoGoals: z.boolean(), goalQuestion: z.boolean() });

/** The input of one unit: what `devd groom-exec` reads. */
const UnitInputSchema = z.strictObject({
  project: z.string(),
  card: z.string(),
  phase: z.enum(["review", "write"]),
  findings: z.string(),
  /** A write unit only: the title and text the writer rewrites. */
  title: z.string().optional(),
  text: z.string().optional(),
  /** A write unit only: read the kinds of the findings first, and write nothing for a goal question or two goals. */
  classify: z.boolean().optional(),
  /** A write unit only: why the last output of the writer was discarded. */
  discarded: z.string().optional(),
});
export type UnitInput = z.infer<typeof UnitInputSchema>;

/** What a review unit gives back: the review and, for a FAIL, the kinds of its findings. */
const ReviewDoneSchema = z.strictObject({
  ok: z.literal(true),
  phase: z.literal("review"),
  review: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.enum(["PASS", "FAIL"]),
      round: z.number(),
      findings: z.string(),
      sha: z.string(),
      tokens: z.strictObject({ input: z.number(), output: z.number() }).optional(),
      cost: z.number().optional(),
    }),
    z.strictObject({ kind: z.literal("capped") }),
  ]),
});
const WriteDoneSchema = z.strictObject({
  ok: z.literal(true),
  phase: z.literal("write"),
  title: z.string(),
  text: z.string(),
  usage: Usage.optional(),
  files: z.array(z.strictObject({ path: z.string(), text: z.string() })),
  /** Set when the unit read the kinds of the findings first; with a goal question or two goals the writer was not called. */
  kinds: Kinds.optional(),
  classifies: z.number().optional(),
});
const UnitResultSchema = z.union([
  ReviewDoneSchema,
  WriteDoneSchema,
  z.strictObject({ ok: z.literal(false), reason: z.string(), limited: z.boolean().optional() }),
]);
export type ReviewDone = z.infer<typeof ReviewDoneSchema>;
export type WriteDone = z.infer<typeof WriteDoneSchema>;
export type UnitDone = ReviewDone | WriteDone;
export type UnitResult = z.infer<typeof UnitResultSchema>;

/** The finding lines of a review: each `- [..]` line; the whole reply when it has none. */
function findingLines(reply: string): string[] {
  const lines = reply.split("\n").filter((l) => /^- \[/.test(l));
  return lines.length > 0 ? lines : [reply];
}

/** The code files that the findings cite, read at the default branch of the project's repo. */
async function citedFiles(
  seams: GroomSeams,
  project: string,
  findings: string,
): Promise<{ path: string; text: string }[]> {
  const paths = new Set<string>();
  for (const m of findings.matchAll(/`([\w@.\-/]+\.\w+)(?::\d+)?`/g)) {
    if (m[1] !== undefined) paths.add(m[1]);
  }
  const files: { path: string; text: string }[] = [];
  for (const path of paths) {
    const text = await seams.readFile(project, path);
    if (text !== null) files.push({ path, text });
  }
  return files;
}

/** The kinds of the findings, one classifier call each; the first failed call ends it. */
async function classified(
  seams: GroomSeams,
  project: string,
  findings: string,
): Promise<{
  kinds: { twoGoals: boolean; goalQuestion: boolean };
  classifies: number;
  usage: { input_tokens: number; output_tokens: number; cost_usd: number };
  error?: string;
  /** The failed call met a usage limit. */
  limited?: boolean;
}> {
  const kinds = { twoGoals: false, goalQuestion: false };
  const usage = { input_tokens: 0, output_tokens: 0, cost_usd: 0 };
  let classifies = 0;
  for (const finding of findingLines(findings)) {
    const one = await seams.classify(finding, project);
    classifies++;
    if (!one.ok)
      return {
        kinds,
        classifies,
        usage,
        error: one.reason,
        ...(one.limited === true ? { limited: true } : {}),
      };
    usage.input_tokens += one.usage?.input_tokens ?? 0;
    usage.output_tokens += one.usage?.output_tokens ?? 0;
    usage.cost_usd += one.usage?.cost_usd ?? 0;
    kinds.twoGoals ||= one.twoGoals;
    kinds.goalQuestion ||= one.goalQuestion;
  }
  return { kinds, classifies, usage };
}

/** A failed unit; `limited` is set only when the call met a usage limit. */
function failedUnit(reason: string, limited: boolean | undefined): UnitResult {
  return limited === true ? { ok: false, reason, limited } : { ok: false, reason };
}

/** The writer unit: reads the files the findings cite, then makes the one writer call. */
async function writeWork(input: UnitInput, seams: GroomSeams): Promise<UnitResult> {
  const read =
    input.classify === true ? await classified(seams, input.project, input.findings) : null;
  const first = { title: input.title ?? "", text: input.text ?? "" };
  if (read?.error !== undefined) return failedUnit(read.error, read.limited);
  // A finding that only the owner or a split can settle gets no writer call.
  if (read !== null && (read.kinds.twoGoals || read.kinds.goalQuestion))
    return {
      ok: true,
      phase: "write",
      ...first,
      files: [],
      kinds: read.kinds,
      classifies: read.classifies,
      usage: read.usage,
    };
  const files = await citedFiles(seams, input.project, input.findings);
  const out = await seams.write(
    {
      ...first,
      findings: input.findings,
      files,
      ...(input.discarded === undefined || input.discarded === ""
        ? {}
        : { discarded: input.discarded }),
    },
    input.project,
  );
  if (!out.ok) return failedUnit(out.reason, out.limited);
  const usage = { ...(read?.usage ?? { input_tokens: 0, output_tokens: 0, cost_usd: 0 }) };
  usage.input_tokens += out.usage?.input_tokens ?? 0;
  usage.output_tokens += out.usage?.output_tokens ?? 0;
  usage.cost_usd += out.usage?.cost_usd ?? 0;
  return {
    ok: true,
    phase: "write",
    title: out.title,
    text: out.text,
    usage,
    files,
    ...(read === null ? {} : { kinds: read.kinds, classifies: read.classifies }),
  };
}

/** The review unit: the review only. The write unit reads the kinds of the findings. */
async function reviewWork(input: UnitInput, seams: GroomSeams): Promise<UnitResult> {
  const review = await seams.review(input.card, input.project);
  if (review.kind === "limited") return { ok: false, reason: review.reason, limited: true };
  if (review.kind === "error") return { ok: false, reason: review.reason };
  return { ok: true, phase: "review", review };
}

/** The body of `devd groom-exec <dir>`: reads `input.json`, calls the model, writes `result.json` by rename. */
export async function runGroomUnit(dir: string, seams: GroomSeams): Promise<void> {
  let result: UnitResult;
  try {
    const input = readInput(dir);
    result = await (input.phase === "write" ? writeWork(input, seams) : reviewWork(input, seams));
  } catch (e) {
    result = { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
  const tmp = join(dir, "result.json.tmp");
  writeFileSync(tmp, JSON.stringify(result));
  renameSync(tmp, join(dir, "result.json"));
}

/** What a directory holds: no result yet, a result that does not parse, or the result. */
export function readResult(dir: string): UnitResult | "none" | "bad" {
  const path = join(dir, "result.json");
  if (!existsSync(path)) return "none";
  try {
    const parsed = UnitResultSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data : "bad";
  } catch {
    return "bad";
  }
}

export const readInput = (dir: string): UnitInput =>
  UnitInputSchema.parse(JSON.parse(readFileSync(join(dir, "input.json"), "utf8")));

/** The time (ms) the claim of a directory was made; 0 when it cannot be read. */
export function claimedAt(dir: string): number {
  try {
    const claim = z
      .object({ at: z.number() })
      .parse(JSON.parse(readFileSync(join(dir, "claim.json"), "utf8")));
    return claim.at;
  } catch {
    return 0;
  }
}

/** The id of the launch that made the directory; empty when it cannot be read. */
export function launchId(dir: string): string {
  try {
    return z
      .object({ id: z.string() })
      .parse(JSON.parse(readFileSync(join(dir, "claim.json"), "utf8"))).id;
  } catch {
    return "";
  }
}

/** What the pass that owns a groom needs to launch a unit. */
export type LaunchCtx = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly store: Pick<
    Store,
    "newestEventOfKind" | "appendEvent" | "atomically" | "addDevdMessage"
  >;
  readonly life: { readonly clock: { now(): number } };
  readonly groomUnits?: GroomUnits | undefined;
  readonly config: {
    readonly tick?: { readonly groom_max_concurrent?: number | undefined } | undefined;
  };
};

/**
 * Records the result of a list query. A failed query counts toward a streak; the one that makes
 * it `QUERY_STREAK` also tells the owner, in the same transaction. A working query ends a streak.
 */
function recordQuery(ctx: LaunchCtx, ok: boolean): void {
  const last = ctx.store.newestEventOfKind("groom.units-query");
  const before = last?.data.ok === false ? Number(last.data.streak ?? 1) : 0;
  if (ok) {
    if (before > 0) ctx.store.appendEvent("groom.units-query", { ok: true, streak: 0 });
    return;
  }
  ctx.store.atomically(() => {
    ctx.store.appendEvent("groom.units-query", { ok: false, streak: before + 1 });
    if (before + 1 !== QUERY_STREAK) return;
    ctx.store.addDevdMessage({
      kind: "tick-error-run",
      type: "message",
      from: "devd",
      to: "owner",
      text: `devd tick: the groom could not list its systemd units in ${QUERY_STREAK} passes in a row, so it starts no model call; check systemctl --user`,
    });
  });
}

/** The result of one try to start a unit. */
export type Launched = "launched" | "exists" | "full" | "query-failed" | "no-launch";

/**
 * Starts the unit of one piece of work, once. The directory of the unit is the claim: a
 * non-recursive `mkdirSync` that fails with EEXIST says the work is already launched. Writes the
 * input and the claim, then runs `systemd-run`; a launch that fails leaves the directory, and the
 * pass that finds it decides whether the unit is dead.
 */
export function launchUnit(
  ctx: LaunchCtx,
  unit: string,
  phase: GroomPhase,
  input: UnitInput,
): Launched {
  const units = ctx.groomUnits;
  if (units === undefined || !unitsReady(units)) return "no-launch";
  const dir = groomDir(ctx.env, unit);
  if (existsSync(dir)) return "exists";
  const live = units.list();
  recordQuery(ctx, live !== null);
  if (live === null) return "query-failed";
  if (live >= (ctx.config.tick?.groom_max_concurrent ?? 3)) return "full";
  try {
    mkdirSync(join(devdHome(ctx.env), "groom"), { recursive: true });
    mkdirSync(dir);
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "EEXIST") return "exists";
    throw e;
  }
  writeFileSync(join(dir, "input.json"), JSON.stringify(input));
  writeFileSync(
    join(dir, "claim.json"),
    JSON.stringify({ at: ctx.life.clock.now(), unit, id: randomUUID() }),
  );
  const env = Object.fromEntries(
    Object.entries(ctx.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
  // Each variable goes by name, so no value is in the argument list.
  const args = [
    "--user",
    "--unit",
    unit,
    "--collect",
    "--same-dir",
    `--property=RuntimeMaxSec=${runtimeMaxS(phase, ctx.env)}`,
    ...Object.keys(env)
      .filter((k) => SETENV_NAME.test(k))
      .flatMap((k) => ["--setenv", k]),
    "devd",
    "groom-exec",
    dir,
  ];
  units.launch({ unit, args, env, cwd: devdHome(ctx.env) });
  return "launched";
}
