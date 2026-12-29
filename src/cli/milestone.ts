import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { mayActAs } from "../core/role-rank.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { selectProject } from "../trackers/cards.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { sessionProject } from "./session-project.ts";

const USAGE = `usage: devd milestone show|add <name>|drop <name>|move <name> <position> [--project <name>]

The milestones a project works, in priority order: the first is the highest. devd starts work
only on cards in these milestones. An empty list keeps every milestone. Only the owner or an EM
session may change the list. Position 1 is first.
`;

const Flags = z.strictObject({ project: z.string().min(1).optional() });

const usage = (deps: CliDeps, why: string): number => {
  deps.err(`devd milestone: ${why}\n${USAGE}`);
  return EXIT_USAGE;
};

const fail = (deps: CliDeps, why: string): number => {
  deps.err(`devd milestone: ${why}\n`);
  return EXIT_FAIL;
};

/** The new list after one change, or the reason it cannot be made. */
function change(
  sub: string,
  list: readonly string[],
  rest: readonly string[],
): { list: string[]; data: Record<string, string | number> } | string {
  const [name, position] = rest;
  if (name === undefined) return `${sub} needs a milestone name`;
  const at = list.indexOf(name);
  if (sub === "add") {
    if (rest.length !== 1) return "add takes one milestone name; quote a name with spaces";
    return at >= 0
      ? `"${name}" is already in the list`
      : { list: [...list, name], data: { name, position: list.length + 1 } };
  }
  if (sub === "drop") {
    if (rest.length !== 1) return "drop takes one milestone name; quote a name with spaces";
    return at < 0
      ? `"${name}" is not in the list`
      : { list: list.filter((m) => m !== name), data: { name } };
  }
  const to = Number(position);
  if (rest.length !== 2 || !Number.isInteger(to) || to < 1 || to > list.length)
    return `move needs a name and a position from 1 to ${list.length}`;
  if (at < 0) return `"${name}" is not in the list`;
  const next = list.filter((m) => m !== name);
  next.splice(to - 1, 0, name);
  return { list: next, data: { name, position: to } };
}

/** The text of a list: numbered lines, or the empty-list line. */
const listText = (list: readonly string[], empty: string): string =>
  list.length === 0 ? empty : list.map((m, i) => `${i + 1}. ${m}`).join("\n");

/** Runs one subcommand on the opened store; returns the exit code. */
function runOn(
  store: Store,
  deps: CliDeps,
  project: string,
  sub: string,
  rest: readonly string[],
  legacy: string | undefined,
): number {
  const list = store.milestoneSet(project, legacy);
  if (sub === "show") {
    deps.out(`${listText(list, "no milestone set: every milestone is worked")}\n`);
    return EXIT_OK;
  }
  const made = change(sub, list, rest);
  if (typeof made === "string") return usage(deps, made);
  store.replaceMilestoneSet(project, made.list);
  store.appendEvent(`milestone.${sub}`, { project, ...made.data });
  deps.out(`${listText(made.list, "the list is empty")}\n`);
  return EXIT_OK;
}

/** `devd milestone show|add|drop|move`: the milestones a project works. */
export async function milestoneCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [sub, ...tail] = args;
  if (sub !== "show" && sub !== "add" && sub !== "drop" && sub !== "move")
    return usage(deps, "give show, add, drop or move");
  const parsed = parseCommand(tail, { project: { type: "string" } }, Flags, z.array(z.string()));
  if (!parsed.ok) return usage(deps, parsed.error);
  const rest = parsed.value.positionals;
  if (sub === "show" && rest.length > 0) return usage(deps, "show takes no name");
  const owner = (deps.env.DEVD_SESSION_ID ?? "") === "";
  if (sub !== "show" && !owner && !mayActAs(deps.env.DEVD_ROLE, "em"))
    return fail(deps, "only the owner or an EM session may change the milestone list");
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const chosen = sessionProject(config.value, home, deps, parsed.value.flags.project);
  if (chosen.error !== undefined) return fail(deps, chosen.error);
  const project = selectProject(config.value, chosen.project);
  if (!project.ok) return fail(deps, "give --project <name>");
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) return fail(deps, describeStoreError(store.error));
  try {
    const legacy = config.value.projects?.[project.value]?.current_milestone;
    return runOn(store.value, deps, project.value, sub, rest, legacy);
  } finally {
    store.value.close();
  }
}
