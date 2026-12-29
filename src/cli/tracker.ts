import { join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { type Config, describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { err, ok, type Result } from "../core/result.ts";
import { describeStoreError, Store } from "../core/store.ts";
import {
  type CardError,
  describeCardError,
  isSetupError,
  type OpenConnection,
  openTlConnection,
} from "../trackers/cards.ts";
import type { Tracker, TrackerError, TrackerMilestone } from "../trackers/tracker.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import {
  handoffRefusal,
  isVerifierCaller,
  projectCallerId,
  sessionProject,
} from "./session-project.ts";
import { parseWhoami } from "./tracker-whoami.ts";

const USAGE = `usage: devd tracker <subcommand> [--project <name>] [--json]

subcommands:
  projects              every project of the workspace: <id>  <name>
  whoami                the Linear user this connection acts as and the credential kind
                        (app or api-key): <name>  <kind>
  milestones [--tracker-project <name|id>]
                        the milestones of a tracker project, lowest sort order first:
                        <sortOrder>  <name>; the default is the project's tracker_project
                        (or the devd project's own name)
  milestone create <name> [--after <name> | --first]
  milestone rename <old> <new>
  milestone move <name> (--after <name> | --first)
                        write the milestones of the project's own tracker_project;
                        a new milestone goes last unless --after or --first says where
`;

const OPTIONS: ParseArgsOptionsConfig = {
  project: { type: "string" },
  json: { type: "boolean" },
};
const Flags = z.strictObject({
  project: z.string().min(1).optional(),
  json: z.boolean().optional(),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The id of the tracker project `value` names. A UUID is the id. Any other value is an
 * exact project name, looked up in `projects()`; no match or several is an error that
 * lists the names with their ids.
 */
export async function resolveTrackerProject(
  tracker: Tracker,
  value: string,
): Promise<Result<string, TrackerError>> {
  if (UUID.test(value)) return ok(value);
  const all = await tracker.projects();
  if (!all.ok) return all;
  const matches = all.value.filter((p) => p.name === value);
  const [only] = matches;
  if (only !== undefined && matches.length === 1) return ok(only.id);
  const listed = all.value.map((p) => `${p.name} (${p.id})`).join(", ") || "none";
  return err({
    kind: "bad-response",
    detail:
      only === undefined
        ? `no tracker project named "${value}"; available: ${listed}`
        : `tracker project name "${value}" is ambiguous: ${matches.map((p) => p.id).join(", ")}`,
  });
}

/** What a write subcommand needs besides the connection. */
type Context = { readonly trackerProject: string };

/** The one milestone of `all` named `name`; none or several is an error naming what was found. */
function lookupMilestone(
  all: readonly TrackerMilestone[],
  name: string,
): Result<TrackerMilestone, TrackerError> {
  const matches = all.filter((m) => m.name === name);
  const [only] = matches;
  if (only !== undefined && matches.length === 1) return ok(only);
  return err({
    kind: "bad-response",
    detail:
      only === undefined
        ? `no milestone named "${name}"; available: ${all.map((m) => m.name).join(", ") || "none"}`
        : `milestone name "${name}" is ambiguous: ${matches.map((m) => m.id).join(", ")}`,
  });
}

/** The sort order for a milestone placed `--first`, after `after`, or (neither) last. */
function orderFor(
  others: readonly TrackerMilestone[],
  after: TrackerMilestone | null,
  first: boolean,
): number {
  if (first) return others[0] === undefined ? 1 : others[0].sortOrder - 1;
  if (after === null) {
    const last = others[others.length - 1];
    return last === undefined ? 1 : last.sortOrder + 1;
  }
  const next = others[others.findIndex((m) => m.id === after.id) + 1];
  return next === undefined ? after.sortOrder + 1 : (after.sortOrder + next.sortOrder) / 2;
}

const milestoneLine = (m: TrackerMilestone): Output => ({
  json: m,
  text: `${m.sortOrder}  ${m.name}`,
});

const PLACE_OPTIONS: ParseArgsOptionsConfig = {
  ...OPTIONS,
  after: { type: "string" },
  first: { type: "boolean" },
};
const PlaceFlags = Flags.extend({
  after: z.string().min(1).optional(),
  first: z.boolean().optional(),
});

/** The milestones of the project, sorted, then `body` with them; the tracker project is resolved first. */
async function withMilestones(
  open: OpenConnection,
  ctx: Context,
  body: (projectId: string, all: TrackerMilestone[]) => Promise<Result<Output, TrackerError>>,
): Promise<Result<Output, TrackerError>> {
  const id = await resolveTrackerProject(open.tracker, ctx.trackerProject);
  if (!id.ok) return id;
  const all = await open.tracker.milestones(id.value);
  return all.ok ? body(id.value, all.value) : all;
}

const exists = (name: string): TrackerError => ({
  kind: "bad-response",
  detail: `milestone "${name}" already exists`,
});

/** The milestone `--after` names, or null without the flag. */
function anchorOf(
  all: readonly TrackerMilestone[],
  after: string | undefined,
): Result<TrackerMilestone | null, TrackerError> {
  return after === undefined ? ok(null) : lookupMilestone(all, after);
}

const written = (res: Result<TrackerMilestone, TrackerError>): Result<Output, TrackerError> =>
  res.ok ? ok(milestoneLine(res.value)) : res;

function parseCreate(args: readonly string[]): Parsed | string {
  const res = parseCommand(args, PLACE_OPTIONS, PlaceFlags, z.tuple([z.string().min(1)]));
  if (!res.ok) return res.error;
  const { after, first } = res.value.flags;
  if (after !== undefined && first === true) return "give --after or --first, not both";
  const [name] = res.value.positionals;
  return {
    project: res.value.flags.project,
    json: res.value.flags.json === true,
    write: true,
    action: (open, ctx) =>
      withMilestones(open, ctx, async (projectId, all) => {
        if (all.some((m) => m.name === name)) return err(exists(name));
        const anchor = anchorOf(all, after);
        if (!anchor.ok) return anchor;
        const order = orderFor(all, anchor.value, first === true);
        return written(await open.tracker.createMilestone(projectId, name, order));
      }),
  };
}

function parseRename(args: readonly string[]): Parsed | string {
  const res = parseCommand(args, OPTIONS, Flags, z.tuple([z.string().min(1), z.string().min(1)]));
  if (!res.ok) return res.error;
  const [old, name] = res.value.positionals;
  return {
    project: res.value.flags.project,
    json: res.value.flags.json === true,
    write: true,
    action: (open, ctx) =>
      withMilestones(open, ctx, async (_projectId, all) => {
        const found = lookupMilestone(all, old);
        if (!found.ok) return found;
        if (all.some((m) => m.name === name)) return err(exists(name));
        return written(await open.tracker.updateMilestone(found.value.id, { name }));
      }),
  };
}

function parseMove(args: readonly string[]): Parsed | string {
  const res = parseCommand(args, PLACE_OPTIONS, PlaceFlags, z.tuple([z.string().min(1)]));
  if (!res.ok) return res.error;
  const { after, first } = res.value.flags;
  const [name] = res.value.positionals;
  if (after !== undefined && first === true) return "give --after or --first, not both";
  if (after === undefined && first !== true) return "give --after <name> or --first";
  if (after === name) return "a milestone cannot move after itself";
  return {
    project: res.value.flags.project,
    json: res.value.flags.json === true,
    write: true,
    action: (open, ctx) =>
      withMilestones(open, ctx, async (_projectId, all) => {
        const moving = lookupMilestone(all, name);
        if (!moving.ok) return moving;
        const anchor = anchorOf(all, after);
        if (!anchor.ok) return anchor;
        const others = all.filter((m) => m.id !== moving.value.id);
        const sortOrder = orderFor(others, anchor.value, first === true);
        return written(await open.tracker.updateMilestone(moving.value.id, { sortOrder }));
      }),
  };
}

function parseMilestone(args: readonly string[]): Parsed | string {
  const [verb, ...rest] = args;
  switch (verb) {
    case "create":
      return parseCreate(rest);
    case "rename":
      return parseRename(rest);
    case "move":
      return parseMove(rest);
    default:
      return `unknown milestone command "${verb ?? ""}"`;
  }
}

type Output = { readonly json: unknown; readonly text: string };
type Parsed = {
  readonly project: string | undefined;
  readonly json: boolean;
  /** True for a subcommand that writes: only the TL's own project, never from an Engineer. */
  readonly write?: true;
  readonly action: (
    open: OpenConnection,
    ctx: Context,
  ) => Promise<Result<Output, CardError | TrackerError>>;
};

function viaTracker(open: OpenConnection, error: TrackerError): CardError {
  const clean: TrackerError =
    error.kind === "not-found" ? error : { ...error, detail: open.redact(error.detail) };
  return { kind: "tracker", connection: open.name, error: clean };
}

function parseSubcommand(name: string, args: readonly string[]): Parsed | string {
  switch (name) {
    case "whoami":
      return parseWhoami(args, OPTIONS, Flags);
    case "projects": {
      const res = parseCommand(args, OPTIONS, Flags, z.tuple([]));
      if (!res.ok) return res.error;
      return {
        project: res.value.flags.project,
        json: res.value.flags.json === true,
        action: async (open) => {
          const all = await open.tracker.projects();
          if (!all.ok) return all;
          const text = all.value.map((p) => `${p.id}  ${p.name}`).join("\n");
          return ok({ json: all.value, text });
        },
      };
    }
    case "milestones": {
      const res = parseCommand(
        args,
        { ...OPTIONS, "tracker-project": { type: "string" } },
        Flags.extend({ "tracker-project": z.string().min(1).optional() }),
        z.tuple([]),
      );
      if (!res.ok) return res.error;
      const given = res.value.flags["tracker-project"];
      return {
        project: res.value.flags.project,
        json: res.value.flags.json === true,
        action: async (open) => {
          const target = given ?? open.project;
          if (target === undefined) {
            return err({ kind: "refused", detail: "give --tracker-project <name|id>" });
          }
          const id = await resolveTrackerProject(open.tracker, target);
          if (!id.ok) return id;
          const all = await open.tracker.milestones(id.value);
          if (!all.ok) return all;
          const text = all.value.map((m) => `${m.sortOrder}  ${m.name}`).join("\n");
          return ok({ json: all.value, text });
        },
      };
    }
    case "milestone":
      return parseMilestone(args);
    default:
      return `unknown subcommand "${name}"`;
  }
}

const isCardError = (e: CardError | TrackerError): e is CardError =>
  e.kind !== "request-failed" && e.kind !== "bad-response" && e.kind !== "not-found";

/**
 * Why a milestone write is refused, or null. An Engineer session never writes. A TL session
 * writes only its own project. A call outside a session is the owner.
 */
function writeRefusal(config: Config, project: string | undefined, deps: CliDeps): string | null {
  const id = projectCallerId(deps.env);
  if (id === undefined || id === "") return null;
  const store = Store.openIn(devdHome(deps.env), config, deps.clock);
  if (!store.ok) return describeStoreError(store.error);
  try {
    const refused = handoffRefusal(store.value, deps.env);
    if (refused !== null) return refused;
    const row = store.value.getSession(id);
    if (row === null) return `DEVD_SESSION_ID ${id} is not a known session`;
    if (row.role === "engineer") return `an engineer session may not write milestones (${id})`;
    if (row.role === "tl" && row.project !== project) {
      return `a TL session writes only its own project (${row.project ?? "none"}), not ${project ?? "none"}`;
    }
    return null;
  } finally {
    store.value.close();
  }
}

/** The exit code of a refused milestone write, or null when it may go on. */
function checkWrite(config: Config, project: string | undefined, deps: CliDeps): number | null {
  const refused = writeRefusal(config, project, deps);
  if (refused !== null) {
    deps.err(`devd tracker: ${refused}\n`);
    return EXIT_FAIL;
  }
  if (config.projects?.[project ?? ""]?.tracker_project === undefined) {
    deps.err(`devd tracker: set projects.${project ?? "<p>"}.tracker_project in the config\n`);
    return EXIT_USAGE;
  }
  return null;
}

/** `devd tracker projects|milestones|milestone`: reads with the TL's key; nothing is written. */
export async function trackerCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [name, ...rest] = args;
  if (name === undefined) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  const parsed = parseSubcommand(name, rest);
  if (typeof parsed === "string") {
    deps.err(`devd tracker: ${parsed}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const resolvedProject = sessionProject(config.value, home, deps, parsed.project);
  if (resolvedProject.error !== undefined) {
    deps.err(`devd tracker: ${resolvedProject.error}\n`);
    return EXIT_USAGE;
  }
  const project = resolvedProject.project;
  if (parsed.write === true) {
    const stopped = checkWrite(config.value, project, deps);
    if (stopped !== null) return stopped;
  }
  const verifier = isVerifierCaller(config.value, deps, home) ? true : undefined;
  const open = openTlConnection(config.value, project, deps.env, home, deps.tracker, verifier);
  if (!open.ok) {
    deps.err(`devd tracker: ${describeCardError(open.error)}\n`);
    return EXIT_USAGE;
  }
  const res = await parsed.action(open.value, {
    trackerProject: config.value.projects?.[project ?? ""]?.tracker_project ?? "",
  });
  return report(res, parsed.json, open.value, deps);
}

function report(
  res: Result<Output, CardError | TrackerError>,
  json: boolean,
  open: OpenConnection,
  deps: CliDeps,
): number {
  if (!res.ok) {
    const error: CardError = isCardError(res.error) ? res.error : viaTracker(open, res.error);
    deps.err(`devd tracker: ${describeCardError(error)}\n`);
    return isSetupError(error) ? EXIT_USAGE : EXIT_FAIL;
  }
  if (json) deps.out(`${JSON.stringify(res.value.json)}\n`);
  else if (res.value.text !== "") deps.out(`${res.value.text}\n`);
  return EXIT_OK;
}
