import { basename, join } from "node:path";
import { loadRepoConfig, repoConfigPath } from "../core/config.ts";
import { engineerName, sameCard, storedKey, trackerId } from "../core/ids.ts";
import { MemoryLogger } from "../core/log.ts";
import {
  type OpenRepair,
  openRepairs,
  REPAIR_ENDED_EVENT,
  REPAIR_EVENT,
} from "../core/repair-records.ts";
import { projectRepositories } from "../core/repositories.ts";
import type { BaseRedRow, Store } from "../core/store.ts";
import { fileOnce } from "../poll/gate-drift.ts";
import { keyIn, type OpenConnection, openConnection } from "../trackers/cards.ts";
import { moveStage } from "../trackers/stage.ts";
import { execOf, repoKeyOf, TAIL_LINES } from "./base-red.ts";
import { endGroom } from "./groom.ts";
import { readGroom } from "./groom-state.ts";
import { recordError, type TickCtx } from "./pass.ts";

/** The event that notes a red repo that no project holds: the EM is asked for a card once. */
const UNPLACED_EVENT = "red-main.repair-unplaced";

/** How many landings the text lists when no commit is known to have passed the checks. */
const LAST_LANDINGS = 10;

/** One repository of one project: where the repair card of its red main can go. */
export type RepoRef = {
  readonly project: string;
  /** The stable key of the repo: its origin. */
  readonly repo: string;
  /** The key of the repo in its project, for the `Repo:` line of the card. */
  readonly name: string;
  /** The configured folder of the repo: a landing event stores it as its repo. */
  readonly dir?: string;
  /** The test command of the repo, which the criterion of the card runs. */
  readonly test: readonly string[] | undefined;
};

/** What the step reads from the machine; a test gives its own. */
export type RepairSeams = {
  /** The repositories of every project that has a tracker connection, by project name. */
  readonly repos: (ctx: TickCtx) => Promise<RepoRef[]>;
};

/** The repositories of the configured projects, read from their folders. */
async function realRepos(ctx: TickCtx): Promise<RepoRef[]> {
  const exec = execOf(ctx.env, ctx.life.clock, ctx.logger ?? new MemoryLogger(ctx.life.clock));
  const found: RepoRef[] = [];
  for (const project of Object.keys(ctx.config.projects ?? {}).sort()) {
    if (ctx.config.projects?.[project]?.connection === undefined) continue;
    for (const place of projectRepositories(ctx.config, project)) {
      const repo = await repoKeyOf(exec, place.path);
      if (repo === null) continue;
      const loaded = loadRepoConfig(repoConfigPath(place.path, join(place.path, ".git")));
      found.push({
        project,
        repo,
        name: place.key ?? project,
        dir: place.path,
        test: loaded.ok ? loaded.value.test : undefined,
      });
    }
  }
  return found;
}

const REAL: RepairSeams = { repos: realRepos };

/** A commit that landed on main, with the card that landed it. */
type Landing = { readonly commit: string; readonly card: string };

/**
 * True when a `card.landed` repo value names the repo: its key, its short name, a path to it or
 * its configured folder.
 */
const namesRepo = (value: unknown, repo: string, name: string, dir?: string): boolean =>
  typeof value === "string" &&
  (value === repo ||
    value === name ||
    (dir !== undefined && value.replace(/\/+$/, "") === dir.replace(/\/+$/, "")) ||
    basename(value.replace(/\.git$/, "")) === name);

/** The commits that cards landed in the repo, oldest first. */
function landingsOf(store: Store, repo: string, name: string, dir?: string): Landing[] {
  const found: Landing[] = [];
  for (const e of store.eventsOfKind("card.landed")) {
    const { card, commit, repos } = e.data;
    if (typeof card !== "string") continue;
    const parts = Array.isArray(repos) ? repos : [];
    const own = parts.find(
      (p) =>
        typeof p === "object" &&
        p !== null &&
        !Array.isArray(p) &&
        namesRepo(p.repo_key, repo, name, dir),
    );
    const sha =
      typeof own === "object" && own !== null && !Array.isArray(own) ? own.commit_sha : undefined;
    if (typeof sha === "string") found.push({ commit: sha, card });
    else if (
      typeof commit === "string" &&
      (e.data.repo === undefined || namesRepo(e.data.repo, repo, name, dir))
    )
      found.push({ commit, card });
  }
  return found;
}

/**
 * The landings that can have broken the checks: those after the newest commit where HQ knows
 * that each check passed, up to the red commit. With no such commit, the last landings.
 */
export function likelyCommits(
  store: Store,
  repo: string,
  name: string,
  red: string,
  checks: readonly string[],
  dir?: string,
): Landing[] {
  const all = landingsOf(store, repo, name, dir);
  const seen = all.findIndex((l) => l.commit === red);
  const upto = seen < 0 ? all.length : seen + 1;
  const landed = all.slice(0, upto);
  // The newest landing that passes each check; the earliest of them bounds the list.
  let bound = Number.POSITIVE_INFINITY;
  for (const check of checks) {
    const at = landed.findLastIndex((l) => store.baseCheck(repo, l.commit, check) === false);
    if (at < 0) return landed.slice(-LAST_LANDINGS);
    bound = Math.min(bound, at);
  }
  return landed.slice(bound + 1);
}

/** The fence for a block of output: longer than any run of backticks inside it. */
function fenceFor(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(longest + 1);
}

/** The card the step files: its title and its text from a fixed template. */
export function repairText(input: {
  readonly name: string;
  readonly test: readonly string[] | undefined;
  readonly checks: readonly string[];
  readonly commit: string;
  readonly likely: readonly Landing[];
  readonly output: string;
}): { title: string; description: string } {
  const { name, checks, commit, output } = input;
  const shown = checks.slice(0, 2).join(", ");
  const more = checks.length > 2 ? ` and ${checks.length - 2} more` : "";
  const title = `Repair main of ${name}: ${shown}${more} fail${checks.length === 1 ? "s" : ""} at ${commit.slice(0, 12)}`;
  const test = (input.test ?? ["bun", "test"]).join(" ");
  const likely =
    input.likely.length === 0
      ? ["* none is known"]
      : input.likely.map((l) => `* ${l.commit.slice(0, 12)} landed by ${l.card}`);
  const fence = fenceFor(output);
  const evidence =
    output.trim() === ""
      ? ["No output of the failed run is kept."]
      : [`Last ${TAIL_LINES} lines of the failed run:`, "", `${fence}`, output, `${fence}`];
  const description = [
    `Repo: ${name}`,
    "",
    "## Goal",
    "",
    `Make these test files pass on main of ${name} again: ${checks.join(", ")}.`,
    "",
    "## Why",
    "",
    `Main of ${name} is red at ${commit.slice(0, 12)}: ${checks.length === 1 ? "this test file fails" : "these test files fail"} on two runs of that commit. Each card that stands on that base is held until main is green. A broken test on main is fixed at once and does not wait in the backlog.`,
    "",
    "The one condition: an open red-main incident holds cards, and this card is the one step that fixes it; it starts first and its gate and ship are not held by that incident.",
    "",
    "Failing test files:",
    ...checks.map((c) => `* ${c}`),
    "",
    `Red commit: ${commit}`,
    "",
    "Likely commits (landed after the last commit where devd saw these checks pass):",
    ...likely,
    "",
    ...evidence,
    "",
    "## Acceptance criteria",
    "",
    `C1 | kind: unit | repo: ${name} | run: \`${test} ${checks.join(" ")}\` | assert: The test command exits 0 for these files. No test of these files is skipped or removed, unless the test itself is wrong and the commit says why.`,
    "",
    "## No real run",
    "",
    "The cause of the red test is not known when this card is filed, so the card cannot name one entry point to run. The closest feasible check is the test command of C1 on the failing files: it runs the real tests of the real code. The Engineer adds a run of the changed behavior when the cause shows one.",
  ].join("\n");
  return { title, description };
}

/** The key a card is stored under, from the connection of its project. */
function cardKeyOf(ctx: TickCtx, project: string, card: string): string {
  const open = openConnection(ctx.config, project, ctx.env, ctx.tracker);
  return open.ok ? keyIn(open.value, card) : card;
}

/** The repair record of a repo after a pass wrote it: its checks and card. */
const recordOf = (store: Store, repo: string): OpenRepair | undefined =>
  openRepairs(store).find((r) => r.repo === repo);

/** Tells the running Engineer of a repair card that new checks fail; none for a landed card. */
function tellEngineer(ctx: TickCtx, r: OpenRepair, text: string): void {
  const key = cardKeyOf(ctx, r.project, r.card);
  if (ctx.store.eventExists("card.landed", { card: key })) return;
  if (ctx.store.newestEngineerSession(key) === null) return;
  ctx.store.addDevdMessage({
    kind: "session-tell",
    type: "message",
    from: "devd",
    to: engineerName(storedKey(key)),
    text,
  });
}

/** The open incident rows of a repo, oldest first, with the commit of the first. */
function checksOf(rows: readonly BaseRedRow[]): { checks: string[]; commit: string } {
  return { checks: rows.map((r) => r.check_id), commit: rows[0]?.base_commit ?? "" };
}

/** Asks the EM once for a card when no project holds the red repo. */
function noteUnplaced(ctx: TickCtx, repo: string, rows: readonly BaseRedRow[]): void {
  const { checks, commit } = checksOf(rows);
  const fresh = checks.filter(
    (check) => !ctx.store.eventExists(UNPLACED_EVENT, { repo, check, commit }),
  );
  if (fresh.length === 0) return;
  for (const check of fresh) ctx.store.appendEvent(UNPLACED_EVENT, { repo, check, commit });
  ctx.store.addDevdMessage({
    kind: "session-tell",
    type: "message",
    from: "devd",
    to: "em",
    text: `main is red: ${fresh.join(", ")} fail on ${commit.slice(0, 12)} of ${basename(repo.replace(/\.git$/, ""))}, and no project with a tracker connection holds this repo, so devd cannot file the repair card: start an urgent bug card for it`,
  });
}

/** Files, or joins, the repair card of one red repo. */
async function fileFor(
  ctx: TickCtx,
  refs: readonly RepoRef[],
  repo: string,
  rows: readonly BaseRedRow[],
): Promise<void> {
  const existing = recordOf(ctx.store, repo);
  const target =
    existing === undefined
      ? [...refs].sort((a, b) => (a.project < b.project ? -1 : 1)).find((r) => r.repo === repo)
      : refs.find((r) => r.repo === repo && r.project === existing.project);
  if (target === undefined) return noteUnplaced(ctx, repo, rows);
  const { checks, commit } = checksOf(rows);
  const fresh = checks.filter((c) => existing?.checks.includes(c) !== true);
  const all = [...(existing?.checks ?? []), ...fresh];
  const tail = ctx.store.eventWhere("main.red", { repo, check: checks[0] ?? "" }, "newest")?.data
    .output;
  const output = typeof tail === "string" ? tail : "";
  const text = repairText({
    name: target.name,
    test: target.test,
    checks: all,
    commit: existing?.commit || commit,
    likely: likelyCommits(
      ctx.store,
      repo,
      target.name,
      existing?.commit || commit,
      all,
      target.dir,
    ),
    output,
  });
  const mark = `New red checks: ${fresh.join(", ")}`;
  const filed = await fileOnce(
    {
      store: ctx.store,
      config: ctx.config,
      env: ctx.env,
      tracker: ctx.tracker,
      warn: (line) => recordError(ctx, target.project, null, "card", line),
    },
    target.project,
    {
      check: "red main repair",
      event: REPAIR_EVENT,
      repo,
      milestone: "current",
      // The record holds the stored key, which verify and ship of any project compare.
      withKey: true,
      card: { ...text, kind: "bug", priority: "urgent" },
      data: { repo, checks: all.join("\n"), commit: existing?.commit || commit },
      // A card that holds every red check adds no comment; the filing still reads its state, so
      // a card that was canceled or closed while main stays red is replaced by a new one.
      ...(fresh.length === 0
        ? {}
        : {
            comment: {
              body: [
                `More checks fail on main at ${commit.slice(0, 12)}.`,
                mark,
                ...(output === "" ? [] : ["", output]),
              ].join("\n"),
              mark,
            },
          }),
    },
  );
  if (filed !== null) await passFiled(ctx, target.project, filed);
  const after = recordOf(ctx.store, repo);
  if (
    existing !== undefined &&
    after !== undefined &&
    after.card === existing.card &&
    fresh.length > 0 &&
    fresh.every((c) => after.checks.includes(c))
  )
    tellEngineer(
      ctx,
      after,
      `main is red in more files: ${fresh.join(", ")} fail on ${commit.slice(0, 12)}; they are part of this card now: fix them with the rest`,
    );
}

/**
 * Records the spec PASS of a repair card that devd just filed. The text comes from a fixed
 * template, so a model review has nothing to judge. The text is read back from the tracker and
 * saved, and the PASS goes to that revision; a later edit makes a new revision with no PASS.
 */
async function passFiled(ctx: TickCtx, project: string, card: string): Promise<void> {
  const open = openConnection(ctx.config, project, ctx.env, ctx.tracker);
  if (!open.ok) return;
  const read = await open.value.tracker.card(trackerId(card));
  if (!read.ok) return;
  const key = keyIn(open.value, card);
  ctx.store.saveCardText({
    card_id: key,
    connection: open.value.name,
    title: read.value.title,
    description: read.value.description,
    saved_at: ctx.life.clock.now(),
  });
  const row = ctx.store.cardState(key);
  if (row !== null) ctx.store.applySpecVerdict(key, row.text_rev, "PASS");
}

/** The commit where main passed the checks of a record: the release commit of its rows. */
function greenCommit(store: Store, r: OpenRepair): string {
  for (const check of r.checks) {
    const released = store.baseRed(r.repo, check)?.released_by;
    if (typeof released === "string") return released;
  }
  return "";
}

/**
 * Ends a repair record whose checks all pass on main. A card that never had an Engineer ends its
 * groom, is Canceled and gets one comment with the green commit; a card with an Engineer stays
 * open and its Engineer gets one message. A failed write leaves the record open for the next pass.
 */
async function endRepair(ctx: TickCtx, r: OpenRepair): Promise<void> {
  const green = greenCommit(ctx.store, r);
  const done = (): void => {
    ctx.store.appendEvent(REPAIR_ENDED_EVENT, {
      project: r.project,
      repo: r.repo,
      card: r.card,
      why: "green",
      commit: green,
    });
  };
  const key = cardKeyOf(ctx, r.project, r.card);
  if (ctx.store.newestEngineerSession(key) !== null) {
    tellEngineer(
      ctx,
      r,
      `main passes the checks of this card again at ${green.slice(0, 12)}: fetch, rebase on origin main and run devd verify again`,
    );
    return done();
  }
  const open = openConnection(ctx.config, r.project, ctx.env, ctx.tracker);
  if (!open.ok) return;
  const cache = { store: ctx.store, clock: ctx.life.clock };
  const groom = readGroom(ctx.store, r.project);
  if (groom !== null && groom.status === "open" && sameCard(groom.card, r.card))
    endGroom(ctx, groom, "main passes the checks of the repair card again");
  const moved = await moveStage(cache, open.value, r.card, "canceled", "red-main-repair", {
    force: true,
  });
  if (moved.failure !== null) return;
  // The record ends only after the comment is written, so a failed write is tried again.
  if (await commentGreen(open.value, r.card, green)) done();
}

/**
 * Writes the one comment of a canceled repair card; true when it is there. The card is read first,
 * so a comment that the tracker took before its answer was lost is not written twice.
 */
async function commentGreen(open: OpenConnection, card: string, green: string): Promise<boolean> {
  const body = `Main passes the checks again at ${green}. No Engineer had started, so devd canceled this card.`;
  const read = await open.tracker.card(trackerId(card));
  if (!read.ok) return false;
  if (read.value.comments.some((c) => c.includes(body))) return true;
  const said = await open.tracker.comment(trackerId(card), body);
  return said.ok;
}

/**
 * The repair step of a pass. For each repo with an open incident it files one urgent bug card for
 * all its red checks, joins a check that turns red while the card is open, and ends a card whose
 * checks all pass again. It runs before the start steps, so the card is ranked first.
 */
export async function redMainRepair(ctx: TickCtx, seams: RepairSeams = REAL): Promise<void> {
  const rows = ctx.store.openBaseRed();
  const open = openRepairs(ctx.store);
  if (rows.length === 0 && open.length === 0) return;
  const refs = await seams.repos(ctx);
  for (const r of open) {
    if (!rows.some((row) => row.repo === r.repo && r.checks.includes(row.check_id)))
      await endRepair(ctx, r);
  }
  const repos = [...new Set(rows.map((row) => row.repo))];
  for (const repo of repos)
    await fileFor(
      ctx,
      refs,
      repo,
      rows.filter((row) => row.repo === repo),
    );
}

/**
 * The projects in pass order with the projects whose repair card waits for a start first: the
 * card has no Engineer session and has not landed. A resume of started work keeps its place.
 */
export function repairProjectsFirst(
  store: Store,
  config: TickCtx["config"],
  env: TickCtx["env"],
  tracker: TickCtx["tracker"],
  projects: readonly string[],
): string[] {
  const waiting = new Set<string>();
  for (const r of openRepairs(store)) {
    const opened = openConnection(config, r.project, env, tracker);
    const key = opened.ok ? keyIn(opened.value, r.card) : r.card;
    if (
      store.newestEngineerSession(key) === null &&
      !store.eventExists("card.landed", { card: key })
    )
      waiting.add(r.project);
  }
  return [...projects.filter((p) => waiting.has(p)), ...projects.filter((p) => !waiting.has(p))];
}
