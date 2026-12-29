import { join } from "node:path";
import { z } from "zod";
import { type Config, describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { CardRef, trackerId } from "../core/ids.ts";
import { MemoryLogger } from "../core/log.ts";
import { openRepairs, REPAIR_EVENT } from "../core/repair-records.ts";
import { projectRepositories } from "../core/repositories.ts";
import { isChiefOfStaff } from "../core/role-rank.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import { execOf, repoKeyOf } from "../tick/base-red.ts";
import {
  describeCardError,
  keyIn,
  type OpenConnection,
  openTlConnection,
} from "../trackers/cards.ts";
import { describeTrackerError, isClosedType } from "../trackers/tracker.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { hqCallOf } from "./hq-call.ts";
import { projectOfCardPrefix } from "./review.ts";

const USAGE = `usage: devd red-main repair <card> --reason <text> [--project <name>]

  repair  name an open card as the repair card of the red main of its repo. The card then takes
          no main-red hold when it ships; it still needs its review PASS and its full test run.
          Only the chief of staff or the owner may run it, on HQ.
`;

/** A refusal: the text, and nothing changed. */
type Refused = { readonly refused: string };
const isRefused = (v: unknown): v is Refused =>
  typeof v === "object" && v !== null && "refused" in v;

/** The project and repo that hold the open incident the card repairs. */
async function incidentOf(
  config: Config,
  store: Store,
  deps: CliDeps,
  home: string,
  only: string | undefined,
): Promise<{ project: string; repo: string } | Refused> {
  const incident = new Set(store.openBaseRed().map((r) => r.repo));
  const exec = execOf(deps.env, deps.clock, new MemoryLogger(deps.clock), deps.exec);
  const found: { project: string; repo: string }[] = [];
  for (const project of Object.keys(config.projects ?? {}).sort()) {
    if (only !== undefined && only !== project) continue;
    if (config.projects?.[project]?.connection === undefined) continue;
    for (const place of projectRepositories(config, project, home)) {
      const repo = await repoKeyOf(exec, place.path);
      if (repo !== null && incident.has(repo)) found.push({ project, repo });
    }
  }
  const [target] = found;
  if (target === undefined)
    return { refused: "no open red-main incident for a repo of the project" };
  if (found.length > 1)
    return { refused: "more than one repo has an open incident; give --project" };
  return target;
}

/** The refusal when the tracker does not show the card as open, else null. */
async function notOpen(open: OpenConnection, card: string): Promise<Refused | null> {
  const id = trackerId(card);
  const read = await open.tracker.card(id);
  if (!read.ok) return { refused: `the card cannot be read: ${describeTrackerError(read.error)}` };
  const doneName = "states" in open.connection ? open.connection.states.done : null;
  const closed = isClosedType(read.value.state.type) || read.value.state.name === doneName;
  return closed ? { refused: `card ${id} is not open (${read.value.state.name})` } : null;
}

/** The caller, when it may name a repair card: the owner or the chief of staff. */
function callerRole(deps: CliDeps, store: Store): "owner" | "chief-of-staff" | Refused {
  const caller = callerOf(deps.env, store);
  if (!caller.ok) return { refused: caller.error };
  if (caller.value.kind === "owner") return "owner";
  const role = caller.value.kind === "session" ? store.getSession(caller.value.from)?.role : null;
  return isChiefOfStaff(role, store.operatorOn)
    ? "chief-of-staff"
    : { refused: "only the chief of staff or the owner names a repair card" };
}

/** Writes the record the tick writes for a card it filed, with the reason and the caller. */
async function nameRepair(
  config: Config,
  store: Store,
  deps: CliDeps,
  home: string,
  flags: { readonly reason: string; readonly project?: string | undefined },
  card: string,
): Promise<string | Refused> {
  const role = callerRole(deps, store);
  if (isRefused(role)) return role;
  const ofCard = projectOfCardPrefix(config, card);
  if (flags.project !== undefined && ofCard !== undefined && flags.project !== ofCard)
    return { refused: `card ${card} belongs to project ${ofCard}, not ${flags.project}` };
  const where = await incidentOf(config, store, deps, home, flags.project ?? ofCard);
  if (isRefused(where)) return where;
  const conn = openTlConnection(config, where.project, deps.env, home, deps.tracker);
  if (!conn.ok) return { refused: describeCardError(conn.error) };
  const id = trackerId(card);
  const closed = await notOpen(conn.value, card);
  if (closed !== null) return closed;
  const before = openRepairs(store).find((r) => r.repo === where.repo) ?? null;
  const rows = store.openBaseRed(where.repo);
  store.appendEvent(REPAIR_EVENT, {
    project: where.project,
    repo: where.repo,
    card: id,
    card_key: keyIn(conn.value, id),
    checks: (before?.checks ?? rows.map((r) => r.check_id)).join("\n"),
    commit: before?.commit || (rows[0]?.base_commit ?? ""),
    reason: flags.reason,
    caller: role,
  });
  return `repair card of ${where.repo} is now ${id}; it replaces ${before?.card ?? "none"}\n`;
}

/** `devd red-main repair <card> --reason <text>`. */
export async function redMainCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [sub, ...rest] = args;
  const parsed =
    sub === "repair"
      ? parseCommand(
          rest,
          { reason: { type: "string" }, project: { type: "string" } },
          z.strictObject({
            reason: z.string().trim().min(1),
            project: z.string().min(1).optional(),
          }),
          z.tuple([CardRef]),
        )
      : null;
  if (parsed === null || !parsed.ok) {
    deps.err(`devd red-main: ${parsed?.error ?? "a subcommand is needed: repair"}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const fail = (why: string): number => {
    deps.err(`devd red-main: refused: ${why}\n`);
    return EXIT_FAIL;
  };
  if (hqCallOf(deps) !== null) return fail("devd red-main repair runs on HQ");
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) {
    deps.err(`devd red-main: ${describeStoreError(opened.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const done = await nameRepair(
      config.value,
      opened.value,
      deps,
      home,
      parsed.value.flags,
      parsed.value.positionals[0],
    );
    if (isRefused(done)) return fail(done.refused);
    deps.out(done);
    return EXIT_OK;
  } finally {
    opened.value.close();
  }
}
