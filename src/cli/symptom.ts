import { join } from "node:path";
import { z } from "zod";
import {
  type Config,
  chiefAlone,
  describeConfigError,
  devdHome,
  loadConfig,
} from "../core/config.ts";
import { chiefWithoutPowers, mayActAs } from "../core/role-rank.ts";
import { describeStoreError, Store, type SymptomExec } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import { byLanding, SYMPTOM_LIMIT_MS, settledChecks } from "../tick/symptom.ts";
import { parseCommand } from "./args.ts";
import { resolveCardArg } from "./card-arg.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { isDoneCard } from "./review-spec.ts";
import { isVerifierCaller, sessionProject } from "./session-project.ts";

const USAGE = `usage: devd symptom replace --card <id> --query <sql> --reason <text> [--project <name>]

Replaces the symptom query of a Done card that devd reads. The card text and state stay as they
are. devd runs the query under the same limit as the read (${SYMPTOM_LIMIT_MS} ms) and refuses one
that fails, runs past the limit or returns no whole number above 0. The next read of the card
uses the newest replaced query. A landing whose baseline could not be read gets a new baseline
from the query. Only the owner, an EM, a TL or a verifier may run it.
`;

const Flags = z.strictObject({
  card: z.string().min(1),
  query: z.string().trim().min(1),
  reason: z.string().trim().min(1),
  project: z.string().min(1).optional(),
});

function usage(deps: CliDeps, why: string): number {
  deps.err(`devd symptom: ${why}\n${USAGE}`);
  return EXIT_USAGE;
}

function fail(deps: CliDeps, why: string): number {
  deps.err(`devd symptom: ${why}\n`);
  return EXIT_FAIL;
}

type Replaced = {
  readonly query: string;
  readonly number: number;
  readonly reason: string;
  readonly by: string;
};

/**
 * Writes the replace event. A landing whose newest read gave no number, and that no check with a
 * number settled, gets a new baseline from the query, and the blocker of the unreadable query closes.
 */
function record(store: Store, card: string, r: Replaced): void {
  const landing = store.newestLandingLenient(card);
  const reads = byLanding(store.eventsOfKind("card.symptom-read"));
  const checks = settledChecks(reads, byLanding(store.eventsOfKind("card.symptom-checked")));
  // A check that found the baseline unreadable does not settle the landing: a new baseline does.
  const settled = landing === null ? undefined : checks.get(landing.id);
  const read =
    landing === null || (settled !== undefined && settled.data.result !== "unreadable")
      ? undefined
      : reads.get(landing.id);
  // Only a read that gave no number is written again; a number stays the baseline.
  if (landing === null || read === undefined || typeof read.data.before === "number") {
    store.appendEvent("card.symptom-replaced", { card, ...r });
    return;
  }
  store.appendEvent("card.symptom-replaced", { card, ...r, reads: [read.id] });
  store.appendEvent("card.symptom-read", {
    card,
    landing: landing.id,
    commit: landing.commit,
    query: r.query,
    before: r.number,
    replaces: read.id,
  });
  for (const b of store.listBlockers({ card }))
    if (b.cause === `symptom-unreadable.${card}`)
      store.closeBlocker(b.id, "the symptom query was replaced", "self");
}

/** A verifier, a TL or an EM (not the chief of staff) may replace a query. */
function mayReplace(store: Store, config: Config, session: string): boolean {
  const row = store.getSession(session);
  const chief = chiefWithoutPowers(
    row?.role,
    config.operator?.enabled === true,
    chiefAlone(config),
  );
  return row?.verifier === true || (mayActAs(row?.role, "tl") && !chief);
}

async function replace(
  args: readonly string[],
  deps: CliDeps,
  exec?: SymptomExec,
): Promise<number> {
  const parsed = parseCommand(
    args,
    {
      card: { type: "string" },
      query: { type: "string" },
      reason: { type: "string" },
      project: { type: "string" },
    },
    Flags,
    z.tuple([]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const { query, reason } = parsed.value.flags;
  const home = devdHome(deps.env);
  const loaded = loadConfig(join(home, "config.json"));
  if (!loaded.ok) return fail(deps, describeConfigError(loaded.error));
  const config = loaded.value;
  const opened = Store.openIn(home, config, deps.clock);
  if (!opened.ok) return fail(deps, describeStoreError(opened.error));
  const store = opened.value;
  if (exec !== undefined) store.symptomExec = exec;
  try {
    const caller = callerOf(deps.env, store);
    if (!caller.ok) return fail(deps, `refused: ${caller.error}`);
    if (caller.value.kind === "session" && !mayReplace(store, config, caller.value.from))
      return fail(deps, "refused: only the owner, an EM, a TL or a verifier may do this");
    const selected = sessionProject(config, home, deps, parsed.value.flags.project);
    if (selected.error !== undefined) return fail(deps, selected.error);
    const resolved = resolveCardArg(config, store, deps, parsed.value.flags.card, selected.project);
    if (!resolved.ok) return fail(deps, resolved.error);
    const card = resolved.value.key;
    const verifier = isVerifierCaller(config, deps, home);
    if (!(await isDoneCard(config, home, deps, card, resolved.value.project, verifier)))
      return fail(deps, `refused: ${card} is not Done; edit its text instead`);
    const run = await store.symptomRun(query, deps.clock.now(), SYMPTOM_LIMIT_MS);
    if (!run.ok) return fail(deps, `refused: the query ${run.why}`);
    if (run.value <= 0) return fail(deps, "refused: the query returns 0 and counts nothing");
    const number = run.value;
    store.atomicallyNow(() =>
      record(store, card, { query, number, reason, by: caller.value.from }),
    );
    deps.out(`replaced the symptom query of ${card}; it read ${number}\n`);
    return EXIT_OK;
  } finally {
    store.close();
  }
}

/** `exec` runs the query in place of the child process: a test passes one. */
export function symptomWith(
  args: readonly string[],
  deps: CliDeps,
  exec?: SymptomExec,
): Promise<number> {
  const [sub, ...rest] = args;
  if (sub !== "replace") return Promise.resolve(usage(deps, "usage: replace"));
  return replace(rest, deps, exec);
}

export function symptomCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  return symptomWith(args, deps);
}
