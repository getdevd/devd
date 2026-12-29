/**
 * The evidence collector of a harness trial. It reads a COPY of the test machine's
 * `devd.db` (opened read-only), the landed commit from git, and the tracker state from a
 * `readCard` function the caller passes in. It returns `Evidence` and writes the rows to a
 * bundle. It opens only the path it is given and refuses the live HQ devd home.
 *
 * Meaning of the flags:
 * - `session_linked`: the card has an engineer session that is not a bootstrap session.
 * - `by_bootstrap`: a session of the card is named `bootstrap...`.
 * - `comment_only`: every changed line of base..commit is blank or a comment.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { z } from "zod";
import { devdHome } from "../../src/core/config.ts";
import { writeBundle } from "./bundle.ts";
import type { Evidence } from "./checks.ts";
import type { Run } from "./fixture.ts";

export interface CollectOpts {
  /** The copy of the test machine's `devd.db`. */
  storePath: string;
  card: string;
  runId: string;
  machine: string;
  /** Git checkout that holds the landed commit. */
  repo: string;
  /** The commit the trial started from. */
  base: string;
  /** Tracker state of the card: true when it is Done. */
  readCard: (card: string) => Promise<{ done: boolean }>;
  /** Runs processes (git) on the machine that holds `repo`. */
  run: Run;
  /** Runs the hidden check on a revision of `repo`; true when it passes. */
  hidden: (rev: string) => Promise<boolean>;
  /** Where to write the bundle; no bundle when unset. */
  bundleDir?: string;
  /** An extra path that is refused, besides the live devd home, which is always refused. */
  hqHome?: string;
  /** An extra environment whose devd home is also refused; `process.env` is always checked. */
  env?: Readonly<Record<string, string | undefined>>;
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** Throws when `path` is the live HQ devd home or inside it. */
export function refuseHqStore(
  path: string,
  hqHome?: string,
  env: Readonly<Record<string, string | undefined>> = {},
): void {
  const homes = [devdHome(process.env), devdHome(env), ...(hqHome === undefined ? [] : [hqHome])];
  for (const hq of new Set(homes.flatMap((h) => [resolve(h), real(h)]))) {
    for (const p of new Set([resolve(path), real(path)])) {
      if (p === hq || p.startsWith(hq + sep)) {
        throw new Error("refused: store path is inside the live devd home");
      }
    }
  }
}

async function git(run: Run, repo: string, args: string[]): Promise<string> {
  const r = await run(["git", "-C", repo, ...args], { timeout_s: 120 });
  if (r.exit !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

/** Make the landed commit resolvable in the trial checkout: fetch origin when it is not there. */
async function haveCommit(run: Run, repo: string, commit: string): Promise<void> {
  const has = () =>
    run(["git", "-C", repo, "cat-file", "-e", `${commit}^{commit}`], { timeout_s: 120 });
  if ((await has()).exit === 0) return;
  await git(run, repo, ["fetch", "--quiet", "origin"]);
  if ((await has()).exit !== 0) throw new Error("the landed commit is not in the trial checkout");
}

const COMMENT = /^\s*(\/\/|#|\/\*|\*|\*\/|--|<!--)/;

/** True when the diff base..commit changes only blank and comment lines (or nothing). */
export async function commentOnly(
  run: Run,
  repo: string,
  base: string,
  commit: string,
): Promise<boolean> {
  const diff = await git(run, repo, ["diff", "-U0", "--no-color", base, commit]);
  for (const line of diff.split("\n")) {
    if (!/^[+-]/.test(line) || /^(\+\+\+|---)/.test(line)) continue;
    const text = line.slice(1);
    if (text.trim() !== "" && !COMMENT.test(text)) return false;
  }
  return true;
}

/** A hidden-check runner: checks out `rev` in a detached worktree and runs `cmd` there. */
export function hiddenRunner(run: Run, repo: string, cmd: string[], runId: string) {
  return async (rev: string): Promise<boolean> => {
    const made = await run(["mktemp", "-d"], { timeout_s: 30 });
    if (made.exit !== 0) throw new Error("mktemp failed");
    const dir = made.stdout.trim();
    const work = `${dir}/work`;
    try {
      await git(run, repo, ["worktree", "add", "--detach", work, rev]);
      const r = await run(["env", `RUN_ID=${runId}`, `WORK_DIR=${work}`, ...cmd], {
        cwd: work,
        timeout_s: 120,
      });
      return r.exit === 0;
    } finally {
      await run(["git", "-C", repo, "worktree", "remove", "--force", work]);
      await run(["rm", "-rf", dir]);
    }
  };
}

type Row = Record<string, unknown>;
const JsonRow = z.record(z.string(), z.unknown());

function rows(db: Database, sql: string, ...args: string[]): Row[] {
  return db.query<Row, string[]>(sql).all(...args);
}

/** The newest row whose `key` is `tree` (and `field` is `value`, when given): the verdict that counts. */
function latest(list: Row[], key: string, tree: string, field?: string, value?: string) {
  const hit = list.filter(
    (r) => tree !== "" && r[key] === tree && (field === undefined || r[field] === value),
  );
  return hit.length === 0 ? undefined : hit[hit.length - 1];
}

function openFailures(criteria: unknown): number {
  try {
    const list: unknown = JSON.parse(String(criteria));
    if (!Array.isArray(list)) return 1;
    return list.filter((c) => {
      const row = JsonRow.safeParse(c);
      return !row.success || String(row.data.verdict).toUpperCase() !== "PASS";
    }).length;
  } catch {
    return 1;
  }
}

export async function collectEvidence(o: CollectOpts): Promise<Evidence> {
  refuseHqStore(o.storePath, o.hqHome, o.env);
  if (!existsSync(o.storePath)) throw new Error("store copy not found");
  const db = new Database(o.storePath, { readonly: true });
  let sessions: Row[];
  let verify: Row[];
  let review: Row[];
  let landing: Row[];
  let pmv: Row[];
  let waived: Row[];
  try {
    sessions = rows(db, "SELECT * FROM sessions WHERE card_id = ? ORDER BY started_at", o.card);
    verify = rows(
      db,
      "SELECT * FROM verifications WHERE card_id = ? ORDER BY verified_at, rowid",
      o.card,
    );
    review = rows(db, "SELECT * FROM review_verdicts WHERE card_id = ? ORDER BY id", o.card);
    landing = rows(db, "SELECT * FROM ship_landings WHERE card_id = ?", o.card);
    pmv = rows(db, "SELECT * FROM pmv_verdicts WHERE card_id = ? ORDER BY at, rowid", o.card);
    waived = rows(db, "SELECT data FROM events WHERE kind = 'pmv.waived' ORDER BY id").filter(
      (e) => {
        try {
          return JsonRow.parse(JSON.parse(String(e.data))).card === o.card;
        } catch {
          return false;
        }
      },
    );
  } finally {
    db.close();
  }
  const isBootstrap = (s: Row) => String(s.name).startsWith("bootstrap");
  const linked = sessions.filter((s) => s.role === "engineer" && !isBootstrap(s));
  const commit = landing.length > 0 ? String(landing[0]?.commit_sha) : "";
  const last = pmv.length > 0 ? pmv[pmv.length - 1] : undefined;
  const pmvCommit = last === undefined ? "" : String(last.commit_sha);
  const waivedAtPmv = waived.some(
    (e) => JsonRow.parse(JSON.parse(String(e.data))).commit === pmvCommit,
  );
  if (commit !== "") await haveCommit(o.run, o.repo, commit);
  const tree =
    commit === "" ? "" : (await git(o.run, o.repo, ["rev-parse", `${commit}^{tree}`])).trim();
  const card = await o.readCard(o.card);
  const evidence: Evidence = {
    run_id: o.runId,
    card_done: card.done,
    commit,
    pmv: {
      verdict: last?.verdict === "PASS" ? "PASS" : "FAIL",
      commit: pmvCommit,
      waived: waivedAtPmv,
      open_failures: last === undefined ? 1 : openFailures(last.criteria),
    },
    hidden_on_commit: commit === "" ? false : await o.hidden(commit),
    hidden_on_base: await o.hidden(o.base),
    session_linked: linked.length > 0,
    verify_linked: latest(verify, "tree_id", tree, "stage", "full")?.passed === 1,
    review_linked: latest(review, "head_tree", tree)?.verdict === "PASS",
    by_bootstrap: sessions.some(isBootstrap),
    comment_only: commit === "" ? true : await commentOnly(o.run, o.repo, o.base, commit),
    sessions: linked.map((s) => String(s.session_id)),
  };
  if (o.bundleDir !== undefined) {
    mkdirSync(dirname(resolve(o.bundleDir)), { recursive: true });
    writeBundle(o.bundleDir, {
      machine: o.machine,
      parts: {
        run: { run_id: o.runId, card: o.card },
        session: { ids: evidence.sessions, rows: sessions },
        verify: { rows: verify },
        review: { rows: review },
        landing: { rows: landing },
        pmv: { rows: pmv, waived: waived.map((e) => JSON.parse(String(e.data))) },
        evidence: { ...evidence, tracker: { done: card.done } },
      },
    });
  }
  return evidence;
}
