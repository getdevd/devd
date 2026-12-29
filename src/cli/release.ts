import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  claudeModelOf,
  describeConfigError,
  devdHome,
  isInstalledEnvironment,
  launchLimits,
  loadConfig,
} from "../core/config.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { chiefWithoutPowers, isEmRole } from "../core/role-rank.ts";
import { describeStoreError, type MessageRow, Store } from "../core/store.ts";
import { repoEnvironment } from "../pmv/landed-env.ts";
import { RELEASE_WORKER_PROMPT, repoConfigOf } from "../sessions/roles.ts";
import { describeSessionError } from "../sessions/runner.ts";
import { dueDecision } from "../tick/deploy-run.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { hqClone, hqCommitDeployed, hqGit, readInstalledVersion } from "./tick.ts";

const USAGE = `usage: devd release run --project <p> --commit <sha>
       devd release status --project <p> [--commit <sha>]
       devd release due --project <p> [--head <sha>] [--after-commits <n>] --json

run     starts one production release of the project's repo at the commit. EM only, on HQ.
        With release.authority "owner" it needs the owner's yes: an answer starting "yes" to
        an ask of class goal that you sent to owner, whose text starts
        "release <project> <sha7+>" with a prefix of the commit. Ask with:
        devd ask owner "release <project> <sha7+> to production?" --class goal --default "do not release"
        Prints the run id and returns at once; the release runs detached and ends at 2 hours.
status  shows the newest run of the project. With --commit it adds one line that says whether
        the installed devd holds the commit (the tag of the installed version): exit 0 deployed
        yes, 1 deployed no, 2 deployed unknown. A run record is not evidence of a deploy.
due     explains whether the head commit is due for a staging release. It reads only: no event,
        no claim; for an installed project it may fetch a missing tag or commit once. It ignores whether the head has a launch already. Exits 1 with
        "due": "unknown" when a commit it needs is not in the local repo.
`;

/** The longest a release run may take (ms). */
export const RELEASE_MS = 2 * 60 * 60 * 1000;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The recipe of a run, in the clone. */
const RECIPE = join(".devd", "release.md");

/** The sections a recipe must have, in the order of the recipe format. */
const SECTIONS: readonly string[] = ["prepare", "run", "deployed", "verified", "rollback"];

/** The prompt of the one model call: the role text, the recipe, then the run; or the refusal. */
export function releasePrompt(
  recipe: string,
  run: { project: string; commit: string },
): { prompt: string } | { refusal: "bad recipe"; detail: string } {
  const heads = new Set(
    recipe.split("\n").flatMap((l) => {
      const m = /^##[ \t]+(\S+)[ \t]*$/.exec(l);
      return m?.[1] === undefined ? [] : [m[1].toLowerCase()];
    }),
  );
  const missing = SECTIONS.filter((s) => !heads.has(s));
  if (missing.length > 0)
    return { refusal: "bad recipe", detail: `missing section ${missing.join(", ")}` };
  const prompt = `${RELEASE_WORKER_PROMPT}\n# Recipe\n\n${recipe}\n\n# Run\n\nproject: ${run.project}\ncommit: ${run.commit}\n`;
  return { prompt };
}

const Flags = z.strictObject({
  project: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{7,40}$/, "--commit takes 7 to 40 lowercase hex digits"),
});
const StatusFlags = z.strictObject({
  project: z.string().min(1),
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,40}$/, "--commit takes 7 to 40 lowercase hex digits")
    .optional(),
});

const fail = (deps: CliDeps, why: string): number => {
  deps.err(`devd release: ${why}\n`);
  return EXIT_FAIL;
};

const usage = (deps: CliDeps, why: string): number => {
  deps.err(`devd release: ${why}\n${USAGE}`);
  return EXIT_USAGE;
};

/** The store of the config, or the refusal text. */
function openStore(
  deps: CliDeps,
): { store: Store; repo: (p: string) => string | undefined } | string {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return describeConfigError(config.error);
  if (config.value.hq !== undefined) return "this machine is a worker; run devd release on HQ";
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) return describeStoreError(store.error);
  return { store: store.value, repo: (p) => config.value.projects?.[p]?.repo };
}

/** The newest `release.started` of the project, with whether it has ended. */
function lastRun(
  store: Store,
  project: string,
): { run: string; commit: string; at: number; end: "finished" | "stopped" | null } | null {
  const started = store.eventWhere("release.started", { project }, "newest");
  if (started === null) return null;
  const run = String(started.data.run);
  const end = store.eventExists("release.finished", { run })
    ? "finished"
    : store.eventExists("release.stopped", { run })
      ? "stopped"
      : null;
  return { run, commit: String(started.data.commit), at: started.at, end };
}

/** Whether `m` is a valid owner ask of this release, with its unused state checked by the caller. */
function askMatches(store: Store, m: MessageRow, project: string, commit: string): boolean {
  if (m.type !== "ask" || m.to_addr !== "owner") return false;
  const sender =
    store.getSession(m.from_addr) ?? store.listSessions().find((s) => s.name === m.from_addr);
  if (sender?.role !== "em") return false;
  if (store.eventWhere("owner.push-class", { message: m.id }, "oldest")?.data.class !== "goal")
    return false;
  const named = /^release (\S+) ([0-9a-f]{7,40})(?![0-9A-Za-z])/im.exec(m.text);
  return named?.[1] === project && commit.startsWith((named[2] ?? "").toLowerCase());
}

/** The id of the ask that holds a valid, unused yes of the owner, or null. */
function validYes(store: Store, project: string, commit: string): number | null {
  const asks = store.asksTo("owner").filter((a) => askMatches(store, a, project, commit));
  for (const ask of asks.reverse()) {
    if (store.eventExists("release.started", { ask: ask.id })) continue;
    const yes = store
      .answersTo(ask.id)
      .some((r) => r.from_addr === "owner" && /^yes(?![0-9A-Za-z])/i.test(r.text.trim()));
    if (yes) return ask.id;
  }
  return null;
}

async function runCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    { project: { type: "string" }, commit: { type: "string" } },
    Flags,
  );
  if (!flags.ok) return usage(deps, `usage: ${flags.error}`);
  const { project, commit } = flags.value;
  const role = deps.env.DEVD_ROLE;
  if (role === "tl") return fail(deps, "a TL may not start a release; ask the EM");
  if (!isEmRole(role)) return fail(deps, "only an EM session may start a release");
  const opened = openStore(deps);
  if (typeof opened === "string") return fail(deps, opened);
  const { store } = opened;
  try {
    if (chiefWithoutPowers(role, store.operatorOn, store.isChiefAlone()))
      return fail(deps, "only an EM session may start a release");
    const repo = opened.repo(project);
    if (repo === undefined) return fail(deps, `no project named ${project}`);
    const authority = repoConfigOf(repo)?.release.authority ?? "owner";
    const started = store.atomicallyNow((): { run: string } | { refusal: string } => {
      const last = lastRun(store, project);
      if (last !== null && last.end === null)
        return { refusal: `${project} already has an unfinished release run ${last.run}` };
      let ask = 0;
      if (authority === "owner") {
        const found = validYes(store, project, commit);
        if (found === null)
          return {
            refusal:
              `no recorded yes: ${project} has authority owner, so it needs an owner reply starting "yes" ` +
              `to an unused ask of class goal from the EM whose text starts "release ${project} <7 or more hex digits of ${commit}>"`,
          };
        ask = found;
      }
      const run = `r-${randomBytes(4).toString("hex")}`;
      store.appendEvent("release.started", { project, commit, ask, run });
      return { run };
    });
    if ("refusal" in started) return fail(deps, started.refusal);
    const { run } = started;
    const sent = await detach(deps, run);
    if (sent !== null) {
      store.appendEvent("release.stopped", { run, reason: "error", detail: sent });
      return fail(deps, `${project} run ${run} did not start: ${sent}`);
    }
    deps.out(`${run}\n`);
    return EXIT_OK;
  } finally {
    store.close();
  }
}

/** Builds the session runner of the config. */
function runnerOf(deps: CliDeps) {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return describeConfigError(config.error);
  const cfg = config.value;
  const model = claudeModelOf(cfg);
  if (model === undefined)
    return `set claude_model, the sessions' model, in ${join(home, "config.json")}`;
  const logger = new JsonlFileLogger(cfg.log_path ?? join(home, "devd.log"), deps.clock);
  return {
    logger,
    runner: deps.runner({
      clock: deps.clock,
      logger,
      lockDir: join(home, "locks"),
      model,
      limits: (r) => launchLimits(cfg, r),
      env: deps.env,
      traceDir: join(home, "once-trace"),
    }),
  };
}

/** Starts `devd release exec <run>` outside this process; the error text, or null. */
async function detach(deps: CliDeps, run: string): Promise<string | null> {
  const made = runnerOf(deps);
  if (typeof made === "string") return made;
  const res = await made.runner.detach(["release", "exec", run]);
  return res.ok ? null : describeSessionError(res.error);
}

/** Ends a run with `release.stopped` and one message to the EM. */
function stop(store: Store, project: string, run: string, reason: string, detail: string): void {
  store.atomicallyNow(() => {
    if (store.eventExists(["release.finished", "release.stopped"], { run })) return;
    store.appendEvent("release.stopped", { run, reason, detail });
    store.addDevdMessage({
      kind: "release-stopped",
      type: "message",
      from: "tick",
      to: "em",
      text: `release of ${project} (run ${run}) stopped: ${reason}${detail === "" ? "" : `: ${detail}`}`,
    });
  });
}

const Report = z.object({ report: z.string() });

/** Clones the run's commit into `clone`; the error text, or null. */
async function cloneRun(
  deps: CliDeps,
  repo: string,
  branch: string,
  commit: string,
  clone: string,
): Promise<string | null> {
  try {
    mkdirSync(dirname(clone), { recursive: true });
    const logger = new JsonlFileLogger(join(devdHome(deps.env), "devd.log"), deps.clock);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
    const git = deps.git({ clock: deps.clock, logger, env });
    return await hqClone(git)(repo, clone, { branch, commit });
  } catch (e) {
    return errorText(e);
  }
}

type Ended = { readonly reason: string; readonly detail: string } | { readonly report: string };

/** The one model call of a run, in the clone; how the run ended. */
async function callModel(deps: CliDeps, clone: string, run: Run): Promise<Ended> {
  const recipePath = join(clone, RECIPE);
  if (!existsSync(recipePath)) return { reason: "error", detail: "no recipe" };
  const made = runnerOf(deps);
  if (typeof made === "string") return { reason: "error", detail: made };
  const built = releasePrompt(readFileSync(recipePath, "utf8"), run);
  if ("refusal" in built) return { reason: built.refusal, detail: built.detail };
  try {
    const res = await made.runner.once({
      prompt: built.prompt,
      schema: Report,
      cwd: clone,
      timeoutMs: RELEASE_MS,
      env: { DEVD_ROLE: "release" },
    });
    if (res.ok) return { report: res.value.value.report };
    const timedOut = res.error.kind === "once-failed" && /timed out/.test(res.error.detail);
    return { reason: timedOut ? "cap" : "failed", detail: describeSessionError(res.error) };
  } catch (e) {
    return { reason: "error", detail: errorText(e) };
  }
}

type Run = { readonly project: string; readonly commit: string; readonly id: string };

/** Ends a run with `release.finished` and one message to the EM. */
function finish(store: Store, run: Run, report: string): void {
  store.atomicallyNow(() => {
    store.appendEvent("release.finished", { run: run.id, report });
    store.addDevdMessage({
      kind: "release-finished",
      type: "message",
      from: "tick",
      to: "em",
      text: `release of ${run.project} (run ${run.id}) finished: ${report.slice(0, 300)}`,
    });
  });
}

/**
 * Claims the run for this process: the first caller makes the folder. Returns null on a claim,
 * "taken" when the folder exists, or the error text of any other failure.
 */
function claim(dir: string): string | null {
  try {
    mkdirSync(dirname(dir), { recursive: true });
    mkdirSync(dir);
    return null;
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "EEXIST") return "taken";
    return e instanceof Error ? e.message : String(e);
  }
}

/** `devd release exec <run>`: the detached process of one run. */
export async function execCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [id, ...extra] = args;
  if (id === undefined || extra.length > 0) return usage(deps, "usage: exec takes one run id");
  const opened = openStore(deps);
  if (typeof opened === "string") return fail(deps, opened);
  const { store } = opened;
  try {
    const started = store.eventWhere("release.started", { run: id }, "newest");
    if (started === null) return fail(deps, `no release run ${id}`);
    if (store.eventExists(["release.finished", "release.stopped"], { run: id }))
      return fail(deps, `release run ${id} has ended`);
    const run: Run = {
      project: String(started.data.project),
      commit: String(started.data.commit),
      id,
    };
    const repo = opened.repo(run.project);
    const repoConfig = repo === undefined ? null : repoConfigOf(repo);
    if (repo === undefined || repoConfig === null) {
      stop(store, run.project, id, "error", `${run.project} has no repo config`);
      return EXIT_OK;
    }
    const dir = join(devdHome(deps.env), "release", run.project, id);
    const claimed = claim(dir);
    if (claimed === "taken") return fail(deps, `release run ${id} is already executing`);
    if (claimed !== null) {
      stop(store, run.project, id, "error", `run folder: ${claimed}`);
      return EXIT_OK;
    }
    const clone = join(dir, "clone");
    const cloned = await cloneRun(deps, repo, repoConfig.default_branch, run.commit, clone);
    const ended: Ended =
      cloned === null
        ? await callModel(deps, clone, run)
        : { reason: "error", detail: `clone: ${cloned}` };
    if ("report" in ended) finish(store, run, ended.report);
    else stop(store, run.project, id, ended.reason, ended.detail);
    return EXIT_OK;
  } finally {
    store.close();
  }
}

/** The `deployed` line of `status --commit` and its exit code. */
async function deployedLine(
  deps: CliDeps,
  commit: string,
  repo: string | undefined,
): Promise<{ line: string; code: number }> {
  const unknown = (why: string) => ({ line: `deployed unknown: ${why}`, code: 2 });
  const env = repo === undefined ? undefined : repoEnvironment(repo);
  if (repo === undefined || env === undefined || !env.ok || env.value === undefined)
    return unknown("no installed environment");
  if (!isInstalledEnvironment(env.value)) return unknown("no installed environment");
  const version = await readInstalledVersion(deps);
  if (version === null) return unknown("installed version unreadable");
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  if (!config.ok) return unknown(`git failed: ${describeConfigError(config.error)}`);
  const got = await hqCommitDeployed(hqGit(deps, config.value))(repo, commit, version);
  if (got.shown === "unknown") return unknown(got.reason);
  const held = got.shown === "yes";
  return {
    line: `deployed ${got.shown}: installed ${version}, tag commit ${got.tagCommit}, ${held ? "holds" : "does not hold"} ${commit}`,
    code: held ? EXIT_OK : EXIT_FAIL,
  };
}

async function statusCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    { project: { type: "string" }, commit: { type: "string" } },
    StatusFlags,
  );
  if (!flags.ok) return usage(deps, `usage: ${flags.error}`);
  const opened = openStore(deps);
  if (typeof opened === "string") return fail(deps, opened);
  try {
    const { project, commit } = flags.value;
    const last = lastRun(opened.store, project);
    if (last === null) deps.out(`${project}: no release run\n`);
    else deps.out(`${project}: run ${last.run} commit ${last.commit} ${last.end ?? "running"}\n`);
    if (commit === undefined) return EXIT_OK;
    const { line, code } = await deployedLine(deps, commit, opened.repo(project));
    deps.out(`${line}\n`);
    return code;
  } finally {
    opened.store.close();
  }
}

const DueFlags = z.strictObject({
  project: z.string().min(1),
  head: z
    .string()
    .regex(/^[0-9a-f]{7,40}$/, "--head takes 7 to 40 lowercase hex digits")
    .optional(),
  "after-commits": z.coerce.number().int().positive().optional(),
  json: z.boolean().optional(),
});

/** `devd release due`: the decision of the tick's due rule, read only. */
async function dueCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    {
      project: { type: "string" },
      head: { type: "string" },
      "after-commits": { type: "string" },
      json: { type: "boolean" },
    },
    DueFlags,
  );
  if (!flags.ok) return usage(deps, `usage: ${flags.error}`);
  if (flags.value.json !== true) return usage(deps, "usage: due takes --json");
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return fail(deps, describeConfigError(config.error));
  const opened = openStore(deps);
  if (typeof opened === "string") return fail(deps, opened);
  const { store } = opened;
  try {
    const { project } = flags.value;
    const repo = opened.repo(project);
    const repoConfig = repo === undefined ? null : repoConfigOf(repo);
    if (repo === undefined || repoConfig === null)
      return fail(deps, `${project} has no repo config`);
    const git = hqGit(deps, config.value);
    // Read-only git: rev-parse, rev-list and merge-base. Nothing here fetches.
    const run = async (args: string[]): Promise<{ code: number | null; out: string }> => {
      const res = await git({ cwd: repo, args, timeoutMs: 60_000 });
      if (!res.ok) throw new Error(`git ${args[0]}: ${res.error}`);
      return { code: res.value.exitCode, out: res.value.stdout.trim() };
    };
    const resolve = async (rev: string): Promise<string | null> => {
      const r = await run(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
      return r.code === 0 ? r.out : null;
    };
    const missing = new Set<string>();
    const head = await resolve(flags.value.head ?? repoConfig.default_branch);
    if (head === null) missing.add(flags.value.head ?? repoConfig.default_branch);
    const threshold = flags.value["after-commits"] ?? repoConfig.release.after_commits;
    const result = { project, head, threshold, ignores: "whether the head has a launch" };
    if (head !== null) {
      const decision = await dueDecision(
        {
          store,
          seams: {
            deployed: hqCommitDeployed(git),
            installedVersion: () => readInstalledVersion(deps),
            commitsAfter: async (_r, h, since) => {
              if (since !== null && (await resolve(since)) === null) {
                missing.add(since);
                return null;
              }
              const c = await run(["rev-list", "--count", since === null ? h : `${since}..${h}`]);
              return c.code === 0 ? Number(c.out) : null;
            },
            descends: async (_r, commit, deployed) => {
              if ((await resolve(commit)) === null) {
                missing.add(commit);
                return null;
              }
              if ((await resolve(deployed)) === null) {
                missing.add(deployed);
                return null;
              }
              return (await run(["merge-base", "--is-ancestor", commit, deployed])).code === 0;
            },
          },
        },
        project,
        { repo, afterCommits: threshold },
        head,
      );
      if (missing.size === 0) {
        deps.out(`${JSON.stringify({ ...result, ...decision }, null, 2)}\n`);
        return EXIT_OK;
      }
    }
    deps.out(`${JSON.stringify({ ...result, due: "unknown", missing: [...missing] }, null, 2)}\n`);
    return EXIT_FAIL;
  } finally {
    store.close();
  }
}

/** `devd release run|status|due|exec`. */
export async function releaseCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "run") return runCommand(rest, deps);
  if (sub === "status") return statusCommand(rest, deps);
  if (sub === "due") return dueCommand(rest, deps);
  if (sub === "exec") return execCommand(rest, deps);
  return usage(deps, "usage: run, status, due or exec");
}
