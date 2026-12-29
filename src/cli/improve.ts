import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { cardRef, LinearId, trackerId } from "../core/ids.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { applyProposal, LinkLedger } from "../improve/apply.ts";
import { type Proposal, ProposalError, ProposalId, ProposalStore } from "../improve/store.ts";
import {
  cardProject,
  createCard,
  describeCardError,
  newCardTarget,
  openTlConnection,
  teamAndParent,
  trackerError,
} from "../trackers/cards.ts";
import { moveStage } from "../trackers/stage.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { withSessionProject } from "./session-project.ts";

const USAGE = `usage: devd improve <subcommand> [--json]

subcommands:
  add --title <t> --goal <g> --criterion <c> [--criterion <c>...] [--changes-setting]
                                record a proposal; prints its id
  approve <id> --by <name>      record the approval (the first one stays)
  attach-report <id> <path>     link a replay report file
  apply <id> --project <name> [--parent <card>]
                                file the approved proposal as a card in Todo; prints the card id
  show <id>                     print a proposal
`;

const OPTIONS: ParseArgsOptionsConfig = {
  json: { type: "boolean" },
  title: { type: "string" },
  goal: { type: "string" },
  criterion: { type: "string", multiple: true },
  "changes-setting": { type: "boolean" },
  by: { type: "string" },
  project: { type: "string" },
  parent: { type: "string" },
};

const Text = z.string().trim().min(1);
const Flags = z.strictObject({
  json: z.boolean().optional(),
  title: Text.optional(),
  goal: Text.optional(),
  criterion: z.array(Text).optional(),
  "changes-setting": z.boolean().optional(),
  by: Text.optional(),
  project: Text.optional(),
  parent: LinearId.optional(),
});

type Output = { readonly json: unknown; readonly text: string };
type Parsed = {
  readonly json: boolean;
  readonly action: (store: ProposalStore, deps: CliDeps) => Promise<Output>;
};

/** Refuses a flag the subcommand does not take. */
function only(flags: z.infer<typeof Flags>, allowed: readonly string[]): string | null {
  const extra = Object.entries(flags).find(
    ([k, v]) => v !== undefined && k !== "json" && !allowed.includes(k),
  );
  return extra === undefined ? null : `unexpected flag --${extra[0]}`;
}

const show = (p: Proposal): string =>
  [
    `${p.id}  ${p.title}`,
    `goal: ${p.goal}`,
    `changes a setting: ${p.changesSetting ? "yes" : "no"}`,
    ...p.criteria.map((c) => `${c.n}. ${c.text}`),
    p.approval === undefined
      ? "not approved"
      : `approved by ${p.approval.by} at ${new Date(p.approval.at).toISOString()}`,
    ...(p.replayReport === undefined ? [] : [`replay report: ${p.replayReport}`]),
  ].join("\n");

function parseAdd(args: readonly string[]): Parsed | string {
  const res = parseCommand(args, OPTIONS, Flags, z.tuple([]));
  if (!res.ok) return res.error;
  const { flags } = res.value;
  const bad = only(flags, ["title", "goal", "criterion", "changes-setting"]);
  if (bad !== null) return bad;
  const { title, goal } = flags;
  if (title === undefined) return "add needs --title <text>";
  if (goal === undefined) return "add needs --goal <text>";
  const criteria = flags.criterion ?? [];
  if (criteria.length === 0) return "add needs at least one --criterion <text>";
  return {
    json: flags.json === true,
    action: async (store) => {
      const p = await store.add({
        title,
        goal,
        changesSetting: flags["changes-setting"] === true,
        criteria,
      });
      return { json: p, text: p.id };
    },
  };
}

function parseApprove(args: readonly string[]): Parsed | string {
  const res = parseCommand(args, OPTIONS, Flags, z.tuple([ProposalId]));
  if (!res.ok) return res.error;
  const { flags } = res.value;
  const bad = only(flags, ["by"]);
  if (bad !== null) return bad;
  const { by } = flags;
  if (by === undefined) return "approve needs --by <name>";
  const [id] = res.value.positionals;
  return {
    json: flags.json === true,
    action: async (store) => {
      const { proposal, first } = await store.approve(id, by);
      const who = proposal.approval?.by ?? by;
      return {
        json: proposal,
        text: first ? `approved ${id}` : `${id} was already approved by ${who}`,
      };
    },
  };
}

function parseAttach(args: readonly string[]): Parsed | string {
  const res = parseCommand(args, OPTIONS, Flags, z.tuple([ProposalId, z.string().min(1)]));
  if (!res.ok) return res.error;
  const { flags } = res.value;
  const bad = only(flags, []);
  if (bad !== null) return bad;
  const [id, given] = res.value.positionals;
  return {
    json: flags.json === true,
    action: async (store, deps) => {
      const path = resolve(deps.cwd, given);
      if (!existsSync(path) || !statSync(path).isFile()) {
        throw new ProposalError(`report ${given}: not a file`);
      }
      const proposal = await store.attachReport(id, path);
      return { json: proposal, text: `attached ${path} to ${id}` };
    },
  };
}

function parseApply(args: readonly string[]): Parsed | string {
  const res = parseCommand(args, OPTIONS, Flags, z.tuple([ProposalId]));
  if (!res.ok) return res.error;
  const { flags } = res.value;
  const bad = only(flags, ["project", "parent"]);
  if (bad !== null) return bad;
  const { project, parent } = flags;
  if (project === undefined) return "apply needs --project <name>";
  const [id] = res.value.positionals;
  return {
    json: flags.json === true,
    action: async (store, deps) => {
      const home = devdHome(deps.env);
      const config = loadConfig(join(home, "config.json"));
      if (!config.ok) throw new ProposalError(describeConfigError(config.error));
      const open = openTlConnection(config.value, project, deps.env, home, deps.tracker);
      if (!open.ok) throw new ProposalError(describeCardError(open.error));
      const db = Store.openIn(home, config.value, deps.clock);
      if (!db.ok) throw new ProposalError(describeStoreError(db.error));
      const cache = { store: db.value, clock: deps.clock };
      try {
        const ledger = new LinkLedger(join(home, "proposals"), deps.clock);
        const { card, created } = await applyProposal(
          store,
          ledger,
          id,
          {
            find: async (title, body) => {
              const states = await open.value.tracker.states();
              if (!states.ok)
                throw new ProposalError(describeCardError(trackerError(open.value, states.error)));
              const ids = states.value
                .filter((st) => st.type === "backlog" || st.type === "unstarted")
                .map((st) => st.id);
              const cards = await open.value.tracker.cardsInStates(ids);
              if (!cards.ok)
                throw new ProposalError(describeCardError(trackerError(open.value, cards.error)));
              for (const c of cards.value.filter((x) => x.title === title)) {
                const detail = await open.value.tracker.card(trackerId(c.id));
                if (detail.ok && detail.value.description === body) return c.id;
              }
              return null;
            },
            file: async (title, description) => {
              const target = await newCardTarget(
                open.value,
                cardProject(open.value, open.value.project, project),
                parent,
              );
              if (!target.ok) throw new ProposalError(describeCardError(target.error));
              const made = await createCard(cache, open.value, {
                title,
                description,
                project: target.value.project,
                kind: "feature",
                priority: "medium",
                ...teamAndParent(target.value),
              });
              if (!made.ok) throw new ProposalError(describeCardError(made.error));
              return made.value.id;
            },
            toTodo: async (cardId) => {
              const moved = await moveStage(cache, open.value, cardRef(cardId), "todo", "improve", {
                force: true,
                plainTodo: true,
              });
              if (moved.failure !== null)
                throw new Error(
                  typeof moved.failure === "string"
                    ? moved.failure
                    : describeCardError(moved.failure),
                );
            },
          },
          () => deps.clock.now(),
        );
        return { json: { proposal: id, card, created }, text: card };
      } finally {
        db.value.close();
      }
    },
  };
}

function parseShow(args: readonly string[]): Parsed | string {
  const res = parseCommand(args, OPTIONS, Flags, z.tuple([ProposalId]));
  if (!res.ok) return res.error;
  const { flags } = res.value;
  const bad = only(flags, []);
  if (bad !== null) return bad;
  const [id] = res.value.positionals;
  return {
    json: flags.json === true,
    action: async (store) => {
      const p = store.get(id);
      if (p === null) throw new ProposalError(`proposal ${id} not found`);
      return { json: p, text: show(p) };
    },
  };
}

function parseSubcommand(name: string, args: readonly string[]): Parsed | string {
  switch (name) {
    case "add":
      return parseAdd(args);
    case "approve":
      return parseApprove(args);
    case "attach-report":
      return parseAttach(args);
    case "apply":
      return parseApply(args);
    case "show":
      return parseShow(args);
    default:
      return `unknown subcommand "${name}"`;
  }
}

/** `devd improve add|approve|attach-report|show`: improvement proposals, one file each in the devd home. */
export async function improveCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [name, ...rest] = args;
  if (name === undefined) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  const inferred = name === "apply" ? withSessionProject(rest, deps) : { args: rest };
  if (inferred.error !== undefined) {
    deps.err(`devd improve: ${inferred.error}\n`);
    return EXIT_USAGE;
  }
  const parsed = parseSubcommand(name, inferred.args);
  if (typeof parsed === "string") {
    deps.err(`devd improve: ${parsed}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const store = new ProposalStore(join(devdHome(deps.env), "proposals"), deps.clock);
  try {
    const res = await parsed.action(store, deps);
    deps.out(parsed.json ? `${JSON.stringify(res.json)}\n` : `${res.text}\n`);
    return EXIT_OK;
  } catch (e) {
    deps.err(`devd improve: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_FAIL;
  }
}
