import { join } from "node:path";
import { z } from "zod";
import {
  type Config,
  describeConfigError,
  devdHome,
  HQ_MACHINE,
  loadConfig,
} from "../core/config.ts";
import { CardRef } from "../core/ids.ts";
import { JsonlFileLogger } from "../core/log.ts";
import type { Store } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import { storedVerifierCriteria } from "../pmv/report.ts";
import { supervisedCard } from "../sessions/local-supervisor.ts";
import { selectConnection } from "../trackers/cards.ts";
import { applyStageProjections } from "../trackers/stage.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { deliver } from "./message-delivery.ts";
import { openSessionDeps } from "./sessions.ts";
import type { Main } from "./tick.ts";

const USAGE = 'usage: devd run <card> --project <name> [--answer <id> "<text>"]\n';

function ownsQuestion(store: Store, id: number, card: string, project: string): boolean {
  const message = store.getMessage(id);
  if (message?.type !== "ask" || message.to_addr !== "owner") return false;
  const sender = store.getSession(message.from_addr);
  return sender?.project === project && supervisedCard(store, sender) === card;
}

function liveBuilder(store: Store, card: string, project: string) {
  return store
    .engineerSessionsOfCard(card, project)
    .find((row) => row.status !== "gone" && !row.verifier && !row.tester);
}

function reportBuilder(builder: NonNullable<ReturnType<typeof liveBuilder>>, deps: CliDeps) {
  if (builder.machine !== HQ_MACHINE) {
    deps.err(`devd run: Engineer ${builder.session_id} is running on ${builder.machine}\n`);
    return EXIT_FAIL;
  }
  deps.out(`Engineer ${builder.session_id}: ${builder.status}\n`);
  return EXIT_OK;
}

async function advanceLanding(
  card: string,
  project: string,
  landing: NonNullable<ReturnType<Store["newestLanding"]>> & { commit: string },
  store: Store,
  deps: CliDeps,
  run: Main,
): Promise<number> {
  const criteria = storedVerifierCriteria(store, card);
  if (!criteria.ok) {
    deps.err(`devd run: the card's criteria cannot be read: ${criteria.error}\n`);
    return EXIT_FAIL;
  }
  if (criteria.value.length === 0) {
    deps.err("devd run: the landing has no independent verification criteria\n");
    return EXIT_FAIL;
  }
  const status = await run(["tick", "--local-verifier", card, "--project", project], deps);
  if (status === EXIT_OK) {
    const connection = store.eventWhere("card.finished", { card }, "newest");
    const finished =
      connection !== null &&
      connection.id > landing.id &&
      connection.data.commit === landing.commit;
    deps.out(
      finished
        ? `Verified and closed landing ${landing.commit}\n`
        : "Waiting for verification or closeout\n",
    );
  }
  return status;
}

async function advance(
  card: string,
  project: string,
  store: Store,
  deps: CliDeps,
  run: Main,
): Promise<number> {
  const questions = store
    .pendingMessages(["owner"])
    .filter((message) => ownsQuestion(store, message.id, card, project));
  if (questions.length > 0) {
    for (const question of questions) deps.out(`Question ${question.id}: ${question.text}\n`);
    return EXIT_OK;
  }
  const landing = store.newestLanding(card);
  if (landing?.commit != null)
    return advanceLanding(card, project, { ...landing, commit: landing.commit }, store, deps, run);

  const builder = liveBuilder(store, card, project);
  if (builder !== undefined) return reportBuilder(builder, deps);
  // Spawn holds the shared admission lock when checking for another live Engineer.
  return run(["spawn", "engineer", "--card", card, "--project", project, "--machine", HQ_MACHINE], {
    ...deps,
    localSupervision: { card, project },
  });
}

async function answerQuestion(
  card: string,
  project: string,
  id: number,
  text: string,
  store: Store,
  deps: CliDeps,
  run: Main,
): Promise<number> {
  if (!ownsQuestion(store, id, card, project)) {
    deps.err(`devd run: question ${id} does not belong to ${project}/${card}\n`);
    return EXIT_FAIL;
  }
  const answer = store.answerAsOwner(id, text);
  if (answer === "not-an-owner-ask") return EXIT_FAIL;
  const question = store.getMessage(id);
  if (answer === "answered") {
    deps.out(`Question ${id} already answered\n`);
    return EXIT_OK;
  }
  deps.out(`Answered ${id}\n`);
  if (question === null) return EXIT_OK;
  const worker = store.getSession(question.from_addr);
  if (worker?.status === "gone" && worker.exit_reason === "blocked") {
    if (store.newestSessionNamed(worker.name)?.session_id !== worker.session_id) {
      deps.err("devd run: the original worker was replaced; its reply remains recorded\n");
      return EXIT_FAIL;
    }
    return run(
      [
        "resume",
        worker.session_id,
        "--message",
        `Continue using the recorded reply to question ${id}.`,
      ],
      deps,
    );
  }
  await deliver(deps, "run", question.from_addr);
  return EXIT_OK;
}

async function applyCardMoves(
  deps: CliDeps,
  config: Config,
  store: Store,
  project: string,
  card: string,
): Promise<boolean> {
  const connection = selectConnection(config, project);
  if (!connection.ok) return true;
  const logPath = config.log_path ?? join(devdHome(deps.env), "devd.log");
  const warnings = await applyStageProjections(
    {
      store,
      clock: deps.clock,
      config,
      env: deps.env,
      factory: deps.tracker,
      logger: new JsonlFileLogger(logPath, deps.clock),
    },
    { card },
  );
  for (const warning of warnings) deps.err(`devd run: ${warning}\n`);
  return warnings.length === 0;
}

/** Advance one card on this host through the shared launch and landed-verification paths. */
export async function runCardCommand(
  args: readonly string[],
  deps: CliDeps,
  run: Main,
): Promise<number> {
  const parsed = parseCommand(
    args,
    { project: { type: "string" }, answer: { type: "string" } },
    z.strictObject({
      project: z.string().min(1),
      answer: z
        .string()
        .regex(/^[1-9][0-9]*$/)
        .transform(Number)
        .pipe(z.int())
        .optional(),
    }),
    z.tuple([CardRef, z.string().trim().min(1).optional()]),
  );
  if (!parsed.ok) {
    deps.err(`devd run: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const {
    positionals: [card, text],
    flags: { project, answer },
  } = parsed.value;
  if ((answer === undefined) !== (text === undefined)) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  if (config.value.hq !== undefined || !Object.hasOwn(config.value.projects ?? {}, project)) {
    deps.err("devd run: use a configured project on the coordinator machine\n");
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "run");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  const { store } = opened.value;
  try {
    const caller = callerOf(deps.env, store);
    if (!caller.ok || caller.value.kind !== "owner") {
      deps.err("devd run: a local operator must supervise the card\n");
      return EXIT_USAGE;
    }
    if (answer !== undefined && text !== undefined)
      return await answerQuestion(card, project, answer, text, store, deps, run);
    if (!(await applyCardMoves(deps, config.value, store, project, card))) return EXIT_FAIL;
    return await advance(card, project, store, deps, run);
  } finally {
    store.close();
  }
}
