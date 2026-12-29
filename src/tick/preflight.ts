import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { draftRecords } from "../core/card-criteria.ts";
import {
  type Config,
  devdHome,
  HQ_MACHINE,
  loadRepoConfig,
  repoConfigPath,
} from "../core/config.ts";
import {
  decisionLine,
  lockDecisions,
  REAL_DECISION_FILES,
  readDecisions,
  replaceDecisions,
} from "../core/decisions.ts";
import { findResource, grantResource, loadKit } from "../core/kit.ts";
import type { MessageKind } from "../core/message-kinds.ts";
import { addOwnerNeed, cardOwnerNeeds, kitOwnerNeed, unmetOwnerNeeds } from "../core/owner-need.ts";
import { runCheck } from "../core/owner-need-check.ts";
import { runSync, spawnDetached } from "../core/run.ts";
import { standaloneInstall } from "../core/stand-in.ts";
import type { EventRow } from "../core/store.ts";
import { runCommands } from "../pmv/pmv.ts";
import { srtPrefix } from "../sessions/srt.ts";
import { isGateCommand } from "../verify/gate-stamp.ts";
import { recordError, type TickCtx } from "./pass.ts";

/** What the pre-launch check reads of a pass. */
export type PreflightCtx = Pick<TickCtx, "env" | "store" | "tell" | "failed" | "tally"> & {
  readonly life: Pick<TickCtx["life"], "clock">;
  /** Test seams: the transient-unit launch, its liveness and the kit check. The defaults are real. */
  readonly preflightSeams?: PreflightSeams;
};

/** The calls that leave this process; a test records them. */
export type PreflightSeams = {
  readonly platform?: string;
  /** Starts `systemd-run` with `args`; the environment of the unit is `env`. True when it started. */
  readonly launch?: (req: {
    readonly unit: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly cwd: string;
  }) => boolean;
  /** True when systemd says the unit is active. */
  readonly active?: (unit: string) => boolean;
  /** True when the kit check exits 0 on HQ. */
  readonly reach?: (check: string) => Promise<boolean>;
};

/** What a project's settings add to one pass of the check. */
export type PreflightOpts = {
  /** The project's kit name. */
  readonly kit?: string | null;
  /** The key under which the store holds the card; the card id when none is given. */
  readonly specKey?: string;
  /**
   * Set on a standalone install: on macOS each command then runs in `srt`, in a checkout of the
   * remote default branch. `allowedHosts` are the configured hosts that add to the default list.
   */
  readonly sandbox?: { readonly allowedHosts: readonly string[] };
};

/** What a sandboxed run needs: the configured hosts that add to the default list. */
type SandboxRun = { readonly allowedHosts: readonly string[] };

/** The starts of one card text after which a check that keeps dying is recorded as `died`. */
const MAX_STARTS = 3;

/** The stderr words that mark a check that cannot run for lack of access. */
const ACCESS_WORDS = [
  "missing secret",
  "missing environment variable",
  "command not found",
  "human-only",
];

/** The exit code of a check that says it lacks access. */
const ACCESS_EXIT = 78;

/** The longest wait inside one pass for the checks to end; a slower run ends in a later pass. */
const WAIT_MS = 10_000;

/** The kinds this module writes. */
const STARTED = "preflight.started";
const KIT_GRANTED = "preflight.kit-granted";
const RESULT = "preflight.result";
const GRANTED = "preflight.granted";
const NOTED = "preflight.noted";

type Check = {
  readonly n: number;
  readonly outcome: "access" | "passes" | "fails";
  readonly key: string;
  /** True when the key is a resource name that the stderr gave, not a word or an exit code. */
  readonly named: boolean;
};

/** The access key of a failed check: the name it lacks, else the word that marked it. */
function accessKey(n: number, stderr: string, code: number): { key: string; named: boolean } {
  const named = /missing (?:environment variable|secret):?\s+([A-Za-z0-9_.-]+)/i.exec(stderr);
  if (named?.[1] !== undefined) return { key: named[1], named: true };
  const word = ACCESS_WORDS.find((w) => stderr.includes(w));
  return {
    key: word !== undefined ? `${word} (criterion ${n})` : `exit ${code} (criterion ${n})`,
    named: false,
  };
}

/** The outcome of one finished check, from its exit code and stderr. */
function classify(n: number, code: number, stderr: string): Check {
  if (code === ACCESS_EXIT || ACCESS_WORDS.some((w) => stderr.includes(w)))
    return { n, outcome: "access", ...accessKey(n, stderr, code) };
  return { n, outcome: code === 0 ? "passes" : "fails", key: "", named: false };
}

export const hashOf = (text: string): string =>
  createHash("sha256").update(text).digest("hex").slice(0, 12);

const alivePid = (pid: unknown): boolean => {
  if (typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** True when systemd says the unit is active. */
function unitActive(unit: string): boolean {
  const res = runSync(["systemctl", "--user", "is-active", unit], { timeoutMs: 10_000 });
  return ["active", "activating", "reloading"].includes(res.stdout.trim());
}

/** True when the run of a `preflight.started` event still runs: its unit, or for an older start its pid. */
const live = (ctx: Pick<PreflightCtx, "preflightSeams">, e: EventRow): boolean =>
  typeof e.data.unit === "string"
    ? (ctx.preflightSeams?.active ?? unitActive)(e.data.unit)
    : alivePid(e.data.pid);

const runDir = (ctx: Pick<PreflightCtx, "env">, card: string, hash: string): string =>
  join(devdHome(ctx.env), "preflight", `${card}-${hash}`);

/** The runs that were started, still live and have no later result. They hold a verifier slot. */
export function runningPreflights(ctx: Pick<PreflightCtx, "store" | "preflightSeams">): number {
  const results = ctx.store.eventsOfKind(RESULT);
  return ctx.store
    .eventsOfKind(STARTED)
    .filter(
      (e) =>
        live(ctx, e) &&
        !results.some(
          (r) => r.id > e.id && r.data.card === e.data.card && r.data.hash === e.data.hash,
        ),
    ).length;
}

/** The access keys that standing decisions already grant. */
function grantedKeys(ctx: Pick<PreflightCtx, "env">): Set<string> {
  const text = readDecisions(join(devdHome(ctx.env), "decisions.md"));
  const keys = new Set<string>();
  if (!text.ok) return keys;
  for (const m of text.value.matchAll(/preflight-access\[([^\]]+)\]/g)) keys.add(m[1] ?? "");
  return keys;
}

/** Records the owner's yes to these keys as a standing decision of the decisions file. */
async function recordGrant(
  ctx: Pick<PreflightCtx, "env" | "life">,
  keys: readonly string[],
  needId: number,
): Promise<void> {
  const path = join(devdHome(ctx.env), "decisions.md");
  mkdirSync(dirname(path), { recursive: true });
  const lock = await lockDecisions(path, ctx.life.clock, 10_000);
  if (!lock.ok) throw new Error(lock.error);
  try {
    const old = readDecisions(path);
    if (!old.ok) throw new Error(old.error);
    const now = ctx.life.clock.now();
    const text = `The owner granted the access ${keys.map((k) => `preflight-access[${k}]`).join(" ")} to the pre-launch checks (owner need ${needId}); never ask for it again`;
    const id = `d-${hashOf(`${now}\n${text}`).slice(0, 8)}`;
    const base = old.value;
    const line = `${decisionLine(text, id, new Date(now).toISOString().slice(0, 10), null)}\n`;
    const failure = replaceDecisions(
      path,
      `${base}${base === "" || base.endsWith("\n") ? "" : "\n"}${line}`,
      REAL_DECISION_FILES,
    );
    if (failure !== null) throw new Error(failure);
  } finally {
    lock.value.release();
  }
}

/** The variable names that `systemd-run --setenv` takes. */
const SETENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The unit name of one start of a card text's checks. */
const unitName = (card: string, hash: string, n: number): string =>
  `devd-preflight-${card.replace(/[^A-Za-z0-9]/g, "-")}-${hash}-${n}`;

/**
 * Makes the disposable checkout of a sandboxed run: the files of the remote default branch, with
 * no `.git` and no uncommitted work, and a link to the repo's packages. Writes the `srt` settings
 * file next to it. Null, with the cause recorded, when `srt` or the archive is missing.
 */
function prepareSandbox(
  ctx: Pick<PreflightCtx, "env" | "store" | "failed" | "tally">,
  at: { project: string; card: string; repo: string; dir: string },
  env: Record<string, string>,
  sandbox: SandboxRun,
): string | null {
  const { project, card, repo, dir } = at;
  const fail = (why: string): null => {
    rmSync(dir, { recursive: true, force: true });
    recordError(ctx, project, card, "record", why);
    return null;
  };
  const srt = Bun.which("srt", { PATH: ctx.env.PATH ?? "" });
  if (srt === null) return fail("srt is not on PATH, so the check cannot run in the sandbox");
  const loaded = loadRepoConfig(repoConfigPath(repo, join(repo, ".git")));
  const branch = loaded.ok ? loaded.value.default_branch : "main";
  const checkout = join(dir, "checkout");
  const tar = join(dir, "checkout.tar");
  mkdirSync(checkout, { recursive: true });
  mkdirSync(join(dir, "tmp"), { recursive: true });
  const archived = runSync(
    ["git", "-C", repo, "archive", "--format=tar", "-o", tar, `refs/remotes/origin/${branch}`],
    { env, timeoutMs: 120_000 },
  );
  const unpacked =
    archived.exitCode === 0 &&
    runSync(["tar", "-xf", tar, "-C", checkout], { env, timeoutMs: 120_000 }).exitCode === 0;
  rmSync(tar, { force: true });
  if (!unpacked)
    return fail(`git archive of origin/${branch} failed, so the check has no checkout`);
  const modules = join(repo, "node_modules");
  if (existsSync(modules)) {
    // The archive may hold a `node_modules` of its own; the installed packages replace it.
    rmSync(join(checkout, "node_modules"), { recursive: true, force: true });
    symlinkSync(modules, join(checkout, "node_modules"));
  }
  srtPrefix(
    { checkout, tmp: join(dir, "tmp"), allowedHosts: sandbox.allowedHosts },
    join(dir, "srt.json"),
    srt,
  );
  return srt;
}

/** The sandbox option of the pre-start runs: on a standalone install only, with the configured hosts. */
export function preflightSandbox(config: Config): Pick<PreflightOpts, "sandbox"> {
  return standaloneInstall(config)
    ? { sandbox: { allowedHosts: config.sessions?.engineer?.allowed_hosts ?? [] } }
    : {};
}

/**
 * Starts the checks of a card as one shell run, each `run:` command once. With `unit` the run is
 * its own transient user unit, so the end of the pass does not end it; else it is a detached
 * process. The run gets every defined variable of the pass. With `sandbox` each command runs in
 * `srt` inside a checkout that the run removes at its end. False when the run did not start.
 */
function startRun(
  ctx: Pick<PreflightCtx, "env" | "store" | "failed" | "tally" | "preflightSeams">,
  project: string,
  card: string,
  hash: string,
  repo: string,
  commands: readonly { n: number; commands: string[] }[],
  unit: string | null,
  sandbox: SandboxRun | null = null,
): boolean {
  const dir = runDir(ctx, card, hash);
  mkdirSync(dir, { recursive: true });
  const env = Object.fromEntries(
    Object.entries(ctx.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
  const srt =
    sandbox === null ? null : prepareSandbox(ctx, { project, card, repo, dir }, env, sandbox);
  if (sandbox !== null && srt === null) return false;
  for (const { n, commands: list } of commands)
    for (const [k, command] of list.entries())
      writeFileSync(join(dir, `${n}-${k}.cmd`), `${command}\n`);
  const script = join(dir, "run.sh");
  // The output files and `done` are written by this shell, outside the sandbox.
  const line =
    srt === null
      ? '  sh "$f" >"$b.out" 2>"$b.err" </dev/null'
      : '  CLAUDE_CODE_TMPDIR="$2/tmp" "$3" --settings "$2/srt.json" -- sh "$f" >"$b.out" 2>"$b.err" </dev/null';
  writeFileSync(
    script,
    [
      'echo $$ >"$2/pid"',
      'cd "$1" || exit 1',
      'for f in "$2"/*.cmd; do',
      '  b="$(dirname "$f")/$(basename "$f" .cmd)"',
      line,
      '  echo $? >"$b.code"',
      "done",
      // The link goes first, so no removal reaches the packages of the repo.
      ...(srt === null ? [] : ['rm -f "$2/checkout/node_modules"', 'rm -rf "$2/checkout"']),
      ': >"$2/done"',
      "",
    ].join("\n"),
  );
  const cwd = srt === null ? repo : join(dir, "checkout");
  const tail = srt === null ? [] : [srt];
  if (unit === null) {
    const child = spawnDetached(["sh", script, cwd, dir, ...tail], { env, cwd });
    child.unref();
    ctx.store.appendEvent(STARTED, { card, hash, project, pid: child.pid, dir });
    return true;
  }
  // Each variable goes by name, so no value is in the argument list.
  const args = [
    "--user",
    "--unit",
    unit,
    "--collect",
    "--same-dir",
    ...Object.keys(env)
      .filter((k) => SETENV_NAME.test(k))
      .flatMap((k) => ["--setenv", k]),
    "sh",
    script,
    repo,
    dir,
  ];
  const launch =
    ctx.preflightSeams?.launch ??
    ((r) =>
      runSync(["systemd-run", ...r.args], { env: { ...r.env }, cwd: r.cwd, timeoutMs: 10_000 })
        .exitCode === 0);
  if (!launch({ unit, args, env, cwd: repo })) return false;
  writeFileSync(join(dir, "unit"), `${unit}\n`);
  ctx.store.appendEvent(STARTED, { card, hash, project, unit, dir });
  return true;
}

/**
 * The finished checks of a run, one for each criterion, or null while it still runs. A criterion
 * lacks access when any command of it does; it passes when any command exits 0.
 */
function readRun(dir: string): Check[] | null {
  if (!existsSync(join(dir, "done"))) return null;
  const byCriterion = new Map<number, Check[]>();
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".code"))) {
    const n = Number.parseInt(f, 10);
    const base = f.slice(0, -".code".length);
    const code = Number.parseInt(readFileSync(join(dir, f), "utf8").trim(), 10);
    const errFile = join(dir, `${base}.err`);
    const err = existsSync(errFile) ? readFileSync(errFile, "utf8") : "";
    byCriterion.set(n, [
      ...(byCriterion.get(n) ?? []),
      classify(n, Number.isNaN(code) ? 1 : code, err),
    ]);
  }
  return [...byCriterion].sort((x, y) => x[0] - y[0]).flatMap(([n, list]) => merge(n, list));
}

/** The checks one criterion gives: each access failure, and one passing check when a command passes. */
function merge(n: number, list: readonly Check[]): Check[] {
  const access = list.filter((c) => c.outcome === "access");
  const passes = list.some((c) => c.outcome === "passes");
  const rest: Check[] = passes
    ? [{ n, outcome: "passes", key: "", named: false }]
    : access.length === 0
      ? [{ n, outcome: "fails", key: "", named: false }]
      : [];
  return [...access, ...rest];
}

/** The criterion that a dead run was on: the first command with no exit code. */
function runningCriterion(dir: string): number | null {
  const names = existsSync(dir) ? readdirSync(dir) : [];
  const first = names
    .filter((f) => f.endsWith(".cmd"))
    .sort()
    .find((f) => !names.includes(`${f.slice(0, -".cmd".length)}.code`));
  return first === undefined ? null : Number.parseInt(first, 10);
}

/** The stored key and text of a card, for the failed review of a result that needs a new text. */
type SpecAt = {
  readonly key: string;
  readonly description: string;
  readonly kit: string | null;
};

const specAt = (card: string, description: string, opts: PreflightOpts): SpecAt => ({
  key: opts.specKey ?? card,
  description,
  kit: opts.kit ?? null,
});

type Verdict = "ready" | "access" | "passes";

const resultOf = (events: readonly EventRow[], hash: string): EventRow | undefined =>
  events.findLast((e) => e.kind === RESULT && e.data.hash === hash);

/** The newest verdict stored for the card text, or null when the check has no result for it. */
export function preflightVerdict(
  store: Pick<PreflightCtx["store"], "cardEventsOfKind">,
  card: string,
  text: string,
): string | null {
  const hash = hashOf(text);
  const result = store.cardEventsOfKind(card, RESULT).findLast((e) => e.data.hash === hash);
  return typeof result?.data.verdict === "string" ? result.data.verdict : null;
}

/** Tells the lead one message about a card text; the delivery is recorded so a failed tell is retried. */
async function noteOnce(
  ctx: PreflightCtx,
  project: string,
  card: string,
  hash: string,
  what: string,
  kind: MessageKind,
  text: string,
): Promise<void> {
  if (
    ctx.store
      .cardEventsOfKind(card, NOTED)
      .some((e) => e.data.hash === hash && e.data.what === what)
  )
    return;
  const res = await ctx.tell(["tell", `tl:${project}`, text], undefined, undefined, kind);
  if (res.exitCode === 0) ctx.store.appendEvent(NOTED, { card, hash, what });
  else
    recordError(ctx, project, card, "record", `tell tl:${project} failed (exit ${res.exitCode})`);
}

/**
 * Stores one failed text review of the checked text, once, so the card has the state of a failed
 * review and the corrector picks it. The finding names the criterion and what must change.
 */
function failSpec(
  ctx: PreflightCtx,
  card: string,
  hash: string,
  at: { readonly key: string; readonly description: string },
  finding: string,
): void {
  if (
    ctx.store
      .cardEventsOfKind(card, NOTED)
      .some((e) => e.data.hash === hash && e.data.what === "spec")
  )
    return;
  const { key, description } = at;
  const rev = ctx.store.cardState(key)?.text_rev;
  // Only the stored text of the card has a state that a review can fail.
  if (rev === undefined || ctx.store.latestCardText(key)?.description !== description) return;
  const round = (ctx.store.specReviewsForCard(key).at(-1)?.round ?? 0) + 1;
  ctx.store.atomically(() => {
    const stored = ctx.store.addSpecReview({
      card_id: key,
      round,
      verdict: "FAIL",
      reply: `VERDICT: FAIL\n${finding}`,
      draft_sha256: createHash("sha256").update(description).digest("hex"),
      draft: description,
    });
    if (stored) ctx.store.applySpecVerdict(key, rev, "FAIL");
    ctx.store.appendEvent(NOTED, { card, hash, what: "spec" });
  });
}

/** The finding of checks that already pass. */
const passesFinding = (criteria: readonly number[]): string =>
  criteria
    .map(
      (n) =>
        `- [criterion ${n}] its check already passes before the change, so it cannot prove the change. Change the criterion so that its command fails before the change and passes after it.`,
    )
    .join("\n");

/** The finding of checks that lack an access which the test kit offers. */
const kitFinding = (criteria: readonly number[], kit: string, use: readonly string[]): string => {
  const names =
    criteria.length > 0 ? criteria.map((n) => `criterion ${n}`).join(", ") : "a criterion";
  return `- [${names}] its check lacks an access that the test kit ${kit} offers and reaches. Change the command to use it: ${use.join("; ")}.`;
};

/** What the kit says of the named keys that failed: the lines of reachable entries, and the needs to raise. */
type KitSplit = {
  readonly own: string[];
  readonly shared: { readonly id: number; readonly resource: string }[];
  readonly use: string[];
};

/** The one unmet need of a kit and resource; it is added when none exists. */
function kitNeedId(
  ctx: PreflightCtx,
  at: {
    readonly project: string;
    readonly card: string;
    readonly kit: string;
    readonly resource: string;
    readonly check: string | undefined;
  },
): number {
  const { project, card, kit, resource, check } = at;
  return (
    kitOwnerNeed(ctx.store, kit, resource)?.id ??
    addOwnerNeed(ctx.store, {
      card,
      what: `${card} cannot start: its acceptance checks lack ${resource} of the test kit ${kit}. Say yes to grant it and set it up on HQ.`,
      env: null,
      machine: HQ_MACHINE,
      project,
      by: "devd",
      kind: "credential",
      resource,
      kit,
      ...(check === undefined ? {} : { check }),
    })
  );
}

/** Sorts each fresh key: one the kit grants or reaches, one that waits for the owner, or a card's own. */
async function splitByKit(
  ctx: PreflightCtx,
  project: string,
  card: string,
  kitName: string,
  fresh: readonly string[],
  named: ReadonlySet<string>,
): Promise<KitSplit> {
  const loaded = loadKit(ctx.env, kitName);
  const kit = loaded.ok ? loaded.value : null;
  const reach =
    ctx.preflightSeams?.reach ??
    (async (c: string) => (await runCheck(c, ctx.life.clock)).exit === 0);
  const out: KitSplit = { own: [], shared: [], use: [] };
  for (const key of fresh) {
    if (!named.has(key)) {
      out.own.push(key);
      continue;
    }
    const entry = kit === null ? undefined : findResource(kit, key);
    // An entry with no check counts as granted: nothing to ask, and the checks run again.
    if (entry?.check === "") continue;
    if (entry !== undefined && (await reach(entry.check))) {
      out.use.push(`${entry.name}: ${entry.use}`);
      continue;
    }
    const resource = entry?.name ?? key;
    const id = kitNeedId(ctx, { project, card, kit: kitName, resource, check: entry?.check });
    out.shared.push({ id, resource });
  }
  return out;
}

/** The one unmet need of a card for access that no kit covers. */
const ownNeed = (ctx: PreflightCtx, project: string, card: string, keys: readonly string[]) =>
  addOwnerNeed(ctx.store, {
    card,
    what: `${card} cannot start: its acceptance checks lack this access: ${keys.join("; ")}. Say yes to grant it and set it up on HQ.`,
    env: null,
    machine: HQ_MACHINE,
    project,
    by: "devd",
  });

/** The kit part of an access result: the shared needs, and whether the lead holds the card. */
const kitFields = (split: KitSplit, kit: string | null) => ({
  ...(split.shared.length === 0 ? {} : { kit, kit_needs: split.shared }),
  ...(split.use.length === 0 ? {} : { hold: true }),
});

/**
 * Records the verdict of finished checks. Every access failure blocks the card; the owner is asked
 * once for the access that no standing decision grants. A passing check is told to the TL.
 */
async function conclude(
  ctx: PreflightCtx,
  project: string,
  card: string,
  hash: string,
  checks: readonly Check[],
  kitName: string | null,
  spec: SpecAt,
): Promise<Verdict> {
  const granted = grantedKeys(ctx);
  const failing = checks.filter((c) => c.outcome === "access");
  if (failing.length > 0) {
    const named = new Set(failing.filter((c) => c.named).map((c) => c.key));
    // A named resource of a kit project is decided by that kit alone: a grant from another
    // environment does not stand for it.
    const standing = (k: string) => granted.has(k) && !(kitName !== null && named.has(k));
    const fresh = [...new Set(failing.map((c) => c.key))].filter((k) => !standing(k));
    const split: KitSplit =
      kitName === null
        ? { own: fresh, shared: [], use: [] }
        : await splitByKit(ctx, project, card, kitName, fresh, named);
    // Access the owner granted but that still fails blocks the card without a new question.
    const need = split.own.length === 0 ? null : ownNeed(ctx, project, card, split.own);
    ctx.store.appendEvent(RESULT, {
      card,
      hash,
      project,
      verdict: "access",
      need,
      keys: split.own,
      ...kitFields(split, kitName),
      ...(split.use.length === 0
        ? {}
        : { use: split.use, criteria: [...new Set(failing.map((c) => c.n))] }),
    });
    if (split.use.length > 0)
      failSpec(
        ctx,
        card,
        hash,
        spec,
        kitFinding([...new Set(failing.map((c) => c.n))], kitName ?? "", split.use),
      );
    return "access";
  }
  const passing = checks.filter((c) => c.outcome === "passes").map((c) => c.n);
  if (passing.length > 0) {
    ctx.store.appendEvent(RESULT, {
      card,
      hash,
      project,
      verdict: "passes",
      criteria: passing,
      gated: true,
    });
    failSpec(ctx, card, hash, spec, passesFinding(passing));
    return "passes";
  }
  ctx.store.appendEvent(RESULT, { card, hash, project, verdict: "ready" });
  return "ready";
}

/** The ids of the needs that an access result waits for: the card's own and the shared ones of the kit. */
function waitedNeeds(result: EventRow): {
  own: number | null;
  shared: { id: number; resource: string }[];
} {
  const own =
    result.data.need === null || result.data.need === undefined ? null : Number(result.data.need);
  const shared = Array.isArray(result.data.kit_needs)
    ? result.data.kit_needs.map((s) => {
        const rec = typeof s === "object" && s !== null && !Array.isArray(s) ? s : {};
        return { id: Number(rec.id), resource: String(rec.resource) };
      })
    : [];
  return { own, shared };
}

/**
 * True when the request of the card itself was closed and not met: the closer said that no access
 * is missing. The shared requests of a kit still count: each must be met first, and is then
 * granted as before.
 */
async function accessClosed(ctx: PreflightCtx, card: string, hash: string, result: EventRow) {
  const { own, shared } = waitedNeeds(result);
  if (result.data.hold === true || own === null) return false;
  const met = new Set(ctx.store.eventsOfKind("owner_need.met").map((e) => e.data.need));
  const closed = ctx.store.eventsOfKind("owner_need.closed").some((e) => e.data.need === own);
  if (met.has(own) || !closed || shared.some((n) => !met.has(n.id))) return false;
  await grantMetKitNeeds(ctx);
  for (const n of shared) grantShared(ctx, card, hash, n);
  return true;
}

/** True when the owner met the need of an access result; the grant is then recorded once. */
async function accessCleared(
  ctx: PreflightCtx,
  card: string,
  hash: string,
  result: EventRow,
  events: readonly EventRow[],
): Promise<boolean> {
  // A resource the kit reaches is no grant: the card waits for text that uses it.
  if (result.data.hold === true) return false;
  const { own, shared } = waitedNeeds(result);
  // Access that was granted before but still fails has no need: the checks run again.
  if (own === null && shared.length === 0) return true;
  const ids = [...(own === null ? [] : [own]), ...shared.map((s) => s.id)];
  // A shared need belongs to the card that raised it, so it is read among all unmet needs.
  const unmet = shared.length > 0 ? unmetOwnerNeeds(ctx.store) : cardOwnerNeeds(ctx.store, card);
  if (ids.some((id) => unmet.some((n) => n.id === id))) return false;
  const met = new Set(ctx.store.eventsOfKind("owner_need.met").map((e) => e.data.need));
  if (ids.some((id) => !met.has(id))) return false;
  if (own !== null && !events.some((e) => e.kind === GRANTED && e.data.need === own)) {
    const keys = Array.isArray(result.data.keys) ? result.data.keys.map(String) : [];
    await recordGrant(ctx, keys, own);
    ctx.store.appendEvent(GRANTED, { card, hash, need: own });
  }
  await grantMetKitNeeds(ctx);
  for (const s of shared) grantShared(ctx, card, hash, s);
  return true;
}

/** Adds the resource of each met need of a kit to that kit, once, whichever card raised the need. */
export async function grantMetKitNeeds(ctx: PreflightCtx): Promise<void> {
  const met = new Set(ctx.store.eventsOfKind("owner_need.met").map((e) => e.data.need));
  const done = new Set(ctx.store.eventsOfKind(KIT_GRANTED).map((e) => e.data.need));
  for (const n of ctx.store.eventsOfKind("owner_need.added")) {
    const { kit, resource, check } = n.data;
    if (typeof kit !== "string" || typeof resource !== "string") continue;
    if (!met.has(n.id) || done.has(n.id)) continue;
    if (!grantedKeys(ctx).has(resource)) await recordGrant(ctx, [resource], n.id);
    grantResource(ctx.env, kit, resource, typeof check === "string" ? check : "");
    ctx.store.appendEvent(KIT_GRANTED, { need: n.id, kit, resource });
  }
}

/** Records, for one card, that the shared need it waited for was granted. */
function grantShared(ctx: PreflightCtx, card: string, hash: string, need: { id: number }): void {
  if (!ctx.store.cardEventsOfKind(card, GRANTED).some((e) => e.data.need === need.id))
    ctx.store.appendEvent(GRANTED, { card, hash, need: need.id });
}

/** Waits a bounded time for a run to end; null when it still runs. */
async function waitRun(ctx: PreflightCtx, dir: string, waitMs: number): Promise<Check[] | null> {
  const end = ctx.life.clock.now() + waitMs;
  let checks = readRun(dir);
  while (checks === null && ctx.life.clock.now() < end) {
    await ctx.life.clock.sleep(50);
    checks = readRun(dir);
  }
  return checks;
}

/** Records the verdict of a card text that holds no runnable check, once. */
function recordNoChecks(ctx: PreflightCtx, project: string, card: string, hash: string): void {
  if (resultOf(ctx.store.cardEventsOfKind(card, RESULT), hash) !== undefined) return;
  ctx.store.appendEvent(RESULT, { card, hash, project, verdict: "no-checks" });
}

/** Records a run that ended with no end marker, and tells the lead once. */
async function recordDied(
  ctx: PreflightCtx,
  project: string,
  card: string,
  hash: string,
  dir: string,
): Promise<void> {
  const criterion = runningCriterion(dir);
  ctx.store.appendEvent(RESULT, { card, hash, project, verdict: "died", criterion });
  await noteOnce(
    ctx,
    project,
    card,
    hash,
    "died",
    "preflight-died",
    `preflight ${card}: the check of ${criterion === null ? "its criteria" : `criterion ${criterion}`} ended ${MAX_STARTS} times with no result. The card does not start; change its text or run the check by hand.`,
  );
}

/**
 * What a kit hold stored before the failed review lacks: the criteria and kit entries of its
 * finished run, else every criterion of the checked text.
 */
function legacyHold(
  ctx: PreflightCtx,
  card: string,
  hash: string,
  spec: SpecAt,
  kitName: string,
  waiting: ReadonlySet<string>,
): { criteria: number[]; use: string[] } {
  const failing = (readRun(runDir(ctx, card, hash)) ?? []).filter((c) => c.outcome === "access");
  const loaded = kitName === "" ? null : loadKit(ctx.env, kitName);
  const kit = loaded?.ok ? loaded.value : null;
  const use = [...new Set(failing.filter((c) => c.named).map((c) => c.key))].flatMap((key) => {
    const entry = kit === null ? undefined : findResource(kit, key);
    // A resource that the hold still waits for is not reachable.
    return entry === undefined || waiting.has(entry.name) || waiting.has(key)
      ? []
      : [`${entry.name}: ${entry.use}`];
  });
  const all = runCommands(draftRecords(spec.description)).map((c) => c.n);
  return { criteria: failing.length > 0 ? failing.map((c) => c.n) : all, use };
}

/** Stores the failed review that a stored `passes` or kit-hold result stands for. */
function failStored(
  ctx: PreflightCtx,
  card: string,
  hash: string,
  result: EventRow,
  spec: SpecAt,
): void {
  const criteria = Array.isArray(result.data.criteria) ? result.data.criteria.map(Number) : [];
  if (result.data.verdict === "passes") {
    failSpec(ctx, card, hash, spec, passesFinding(criteria));
    return;
  }
  const kit = typeof result.data.kit === "string" ? result.data.kit : (spec.kit ?? "");
  const held = Array.isArray(result.data.use)
    ? null
    : legacyHold(
        ctx,
        card,
        hash,
        spec,
        kit,
        new Set(waitedNeeds(result).shared.map((n) => n.resource)),
      );
  const use = Array.isArray(result.data.use) ? result.data.use.map(String) : (held?.use ?? []);
  const named = criteria.length > 0 ? criteria : (held?.criteria ?? []);
  failSpec(ctx, card, hash, spec, kitFinding(named, kit, use));
}

/** The answer that a recorded result already gives; null when the card still needs its checks. */
async function settledBy(
  ctx: PreflightCtx,
  card: string,
  hash: string,
  events: readonly EventRow[],
  result: EventRow | undefined,
  spec: SpecAt,
): Promise<boolean | null> {
  const verdict = result?.data.verdict;
  if (verdict === "ready" || verdict === "no-checks") return true;
  if (verdict === "died") return false;
  if (
    result !== undefined &&
    (verdict === "passes" || (verdict === "access" && result.data.hold === true))
  ) {
    // A result from before the failed review gets its review now, one time.
    failStored(ctx, card, hash, result, spec);
    return false;
  }
  if (verdict === "access" && result !== undefined && (await accessClosed(ctx, card, hash, result)))
    return true;
  if (
    verdict === "access" &&
    result !== undefined &&
    !(await accessCleared(ctx, card, hash, result, events))
  )
    return false;
  return null;
}

/**
 * Starts the run of a card whose run is not live. True when the card must wait instead: its run
 * died for good, no slot is free or the start failed.
 */
async function beginRun(
  ctx: PreflightCtx,
  run: {
    readonly project: string;
    readonly repo: string;
    readonly card: string;
    readonly hash: string;
    readonly commands: readonly { n: number; commands: string[] }[];
  },
  dir: string,
  seen: { readonly starts: number; readonly current: boolean; readonly free: number },
  sandbox: SandboxRun | undefined,
): Promise<boolean> {
  const { project, repo, card, hash, commands } = run;
  if (seen.current && seen.starts >= MAX_STARTS) {
    await recordDied(ctx, project, card, hash, dir);
    return true;
  }
  if (seen.free <= 0) return true;
  rmSync(dir, { recursive: true, force: true });
  const unit =
    ctx.preflightSeams?.launch !== undefined ||
    (ctx.preflightSeams?.platform ?? process.platform) === "linux"
      ? unitName(card, hash, seen.starts + 1)
      : null;
  const boxed =
    sandbox !== undefined && (ctx.preflightSeams?.platform ?? process.platform) === "darwin";
  if (
    startRun(ctx, project, card, hash, repo, commands, boxed ? null : unit, boxed ? sandbox : null)
  )
    return false;
  // A sandbox that did not set up has recorded its own cause.
  if (!boxed) recordError(ctx, project, card, "record", "the check's unit did not start");
  return true;
}

const PackageJson = z.object({ scripts: z.record(z.string(), z.string()).optional() });

/** The `scripts` of the repo's package.json; empty when the file is missing or unreadable. */
function packageScripts(repo: string): Record<string, string> {
  try {
    const pkg = PackageJson.safeParse(JSON.parse(readFileSync(join(repo, "package.json"), "utf8")));
    return pkg.success ? (pkg.data.scripts ?? {}) : {};
  } catch {
    return {};
  }
}

/** The words of a command, split on white space. */
const wordsOf = (command: string): string[] => command.trim().split(/\s+/);

/**
 * The spellings of the repo's own lint and test commands from its config: each command, and
 * `bun run <name>` or `npm run <name>` for a package.json script that is exactly one of them.
 * A config that is missing or not valid adds none.
 */
function repoGateSpellings(repo: string, scripts: Record<string, string>): string[][] {
  try {
    const loaded = loadRepoConfig(repoConfigPath(repo, join(repo, ".git")));
    if (!loaded.ok) return [];
    const commands = [loaded.value.lint, loaded.value.test]
      .filter((c) => c !== undefined)
      .map((c) => [...c]);
    const mapped = Object.entries(scripts).filter(([, body]) =>
      commands.some((c) => c.join(" ") === wordsOf(body).join(" ")),
    );
    return [
      ...commands,
      ...mapped.flatMap(([name]) => [
        ["bun", "run", name],
        ["npm", "run", name],
      ]),
    ];
  } catch {
    return [];
  }
}

/** The commands that are not the repo's own gate; a criterion left with none is dropped. */
function withoutGates(
  repo: string,
  list: readonly { n: number; commands: string[] }[],
): { n: number; commands: string[] }[] {
  const scripts = packageScripts(repo);
  const own = repoGateSpellings(repo, scripts);
  // The repo's own spellings match the whole command; only the devd gate splits on `&&`.
  const isGate = (command: string): boolean => {
    const argv = wordsOf(command);
    return (
      isGateCommand(command, scripts) ||
      own.some((s) => s.length === argv.length && s.every((w, i) => w === argv[i]))
    );
  };
  return list
    .map(({ n, commands }) => ({ n, commands: commands.filter((c) => !isGate(c)) }))
    .filter((c) => c.commands.length > 0);
}

/**
 * Runs each `run:` command of the card once before its Engineer starts. True when the card may
 * start; false when it waits (a run is on its way, no verifier slot is free, access is missing
 * or a check already passes). The card text always gets a recorded result, the run is its own
 * unit on Linux, and a run that keeps dying is recorded as `died`. A command that only runs the
 * repo's own gate is no start condition and is left out.
 */
export async function preflightAdmits(
  ctx: PreflightCtx,
  project: string,
  repo: string,
  card: string,
  description: string,
  slotLimit: number,
  verifiersBusy: number,
  waitMs = WAIT_MS,
  opts: PreflightOpts = {},
): Promise<boolean> {
  await grantMetKitNeeds(ctx);
  const commands = withoutGates(repo, runCommands(draftRecords(description)));
  const hash = hashOf(description);
  if (commands.length === 0) {
    recordNoChecks(ctx, project, card, hash);
    return true;
  }
  const events = ctx.store.cardEventsOfKind(card, RESULT, STARTED, GRANTED);
  // A passes result stored before the repo's gate commands were left out may rest on one: check again.
  const stored = resultOf(events, hash);
  const result =
    stored?.data.verdict === "passes" && stored.data.gated !== true ? undefined : stored;
  const spec = specAt(card, description, opts);
  const settled = await settledBy(ctx, card, hash, events, result, spec);
  if (settled !== null) return settled;
  const dir = runDir(ctx, card, hash);
  // The stale result is a boundary: a run that started before it is an old run, not this one.
  const floor = stored !== undefined && result === undefined ? stored.id : 0;
  const starts = events.filter((e) => e.kind === STARTED && e.data.hash === hash && e.id > floor);
  const started = starts.at(-1);
  // A run is current when it started after the last result and still runs or has ended.
  const current = started !== undefined && (result === undefined || result.id < started.id);
  const running = current && (existsSync(join(dir, "done")) || live(ctx, started));
  if (!running) {
    const stop = await beginRun(
      ctx,
      { project, repo, card, hash, commands },
      dir,
      {
        starts: starts.length,
        current,
        free: slotLimit - verifiersBusy - runningPreflights(ctx),
      },
      opts.sandbox,
    );
    if (stop) return false;
  }
  const checks = await waitRun(ctx, dir, waitMs);
  if (checks === null) return false;
  return (await conclude(ctx, project, card, hash, checks, opts.kit ?? null, spec)) === "ready";
}
