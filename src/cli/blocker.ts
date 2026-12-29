import { z } from "zod";
import { devdHome } from "../core/config.ts";
import {
  chiefWithoutPowers,
  isChiefOfStaff,
  isEmRole,
  mayAnswerBlocker,
} from "../core/role-rank.ts";
import { standInAddresses } from "../core/stand-in.ts";
import { ASK_BLOCKER } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import { answerBlocker, escalateBlocker } from "../tick/blocker.ts";
import { describeCardError, openTlConnection } from "../trackers/cards.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { open } from "./message-delivery.ts";

const USAGE = `usage: devd blocker escalate <blocker id> --reason <text>
       devd blocker missing <blocker id> --capability <text>
       devd blocker answer <blocker id> --text <text>
       devd blocker hand <blocker id> --reason <text>

  escalate  the TL ends its part: the EM owns the blocker; the card shows "blocked on EM"
  missing   the TL lacks a tool or a right: escalates as above and records a capability gap
  answer    the EM answers a blocker that waits on it
  hand      the EM or the owner moves a blocker held by the owner to the EM
`;

const Id = z
  .string()
  .regex(/^[1-9]\d*$/, "the blocker id is a number")
  .transform(Number);

function usage(deps: CliDeps, why: string): number {
  deps.err(`devd blocker: ${why}\n${USAGE}`);
  return EXIT_USAGE;
}

/** `devd blocker escalate|missing|answer`. */
export async function blockerCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "escalate") return handOver(rest, deps, "reason");
  if (sub === "missing") return handOver(rest, deps, "capability");
  if (sub === "answer") return answer(rest, deps);
  if (sub === "hand") return hand(rest, deps);
  return usage(deps, sub === undefined ? "a subcommand is needed" : `unknown subcommand ${sub}`);
}

async function handOver(
  args: readonly string[],
  deps: CliDeps,
  flag: "reason" | "capability",
): Promise<number> {
  const parsed = parseCommand(
    args,
    { [flag]: { type: "string" } },
    z.strictObject({ [flag]: z.string().trim().min(1) }),
    z.tuple([Id]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const [id] = parsed.value.positionals;
  const text = String(parsed.value.flags[flag]);
  const opened = open(deps, "blocker");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  const { store, config } = opened;
  try {
    const caller = callerOf(deps.env, store);
    if (!caller.ok) {
      deps.err(`devd blocker: refused: ${caller.error}\n`);
      return EXIT_FAIL;
    }
    const b = store.getBlocker(id);
    if (b === null) {
      deps.err(`devd blocker: refused: no blocker ${id}\n`);
      return EXIT_FAIL;
    }
    const row = caller.value.kind === "session" ? store.getSession(caller.value.from) : null;
    if (row?.role !== "tl" || row.project !== b.project) {
      deps.err(`devd blocker: refused: only the TL of project ${b.project} ends its part\n`);
      return EXIT_FAIL;
    }
    const home = devdHome(deps.env);
    const conn = openTlConnection(config, b.project, deps.env, home, deps.tracker);
    if (!conn.ok) {
      deps.err(`devd blocker: ${describeCardError(conn.error)}\n`);
      return EXIT_FAIL;
    }
    const done = await escalateBlocker(store, conn.value.tracker, id, text, {
      by: caller.value.from,
      ...(flag === "capability" ? { capability: text } : {}),
    });
    if (!done.ok) {
      deps.err(`devd blocker: refused: ${done.error}\n`);
      return EXIT_FAIL;
    }
    deps.out(`blocker ${id} is with the EM\n`);
    return EXIT_OK;
  } finally {
    store.close();
  }
}

function answer(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { text: { type: "string" } },
    z.strictObject({ text: z.string().trim().min(1) }),
    z.tuple([Id]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const [id] = parsed.value.positionals;
  const opened = open(deps, "blocker");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  const { store, config } = opened;
  try {
    const caller = callerOf(deps.env, store);
    if (!caller.ok) {
      deps.err(`devd blocker: refused: ${caller.error}\n`);
      return EXIT_FAIL;
    }
    const role =
      caller.value.kind === "session" ? store.getSession(caller.value.from)?.role : "owner";
    if (!mayAnswerBlocker(role, store.operatorOn)) {
      // With no tech lead the chief of staff holds a card or need blocker, and answers it.
      const b = store.getBlocker(id);
      const holds =
        isChiefOfStaff(role, store.operatorOn) &&
        standInAddresses(config).length > 0 &&
        b !== null &&
        b.owner === "em" &&
        b.kind !== ASK_BLOCKER;
      if (!holds) {
        deps.err("devd blocker: refused: only the EM answers a blocker\n");
        return EXIT_FAIL;
      }
    }
    const refused = answerBlocker(store, id, parsed.value.flags.text);
    if (refused !== null) {
      deps.err(`devd blocker: refused: ${refused}\n`);
      return EXIT_FAIL;
    }
    deps.out(`blocker ${id} is answered\n`);
    return EXIT_OK;
  } finally {
    store.close();
  }
}

function hand(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { reason: { type: "string" } },
    z.strictObject({ reason: z.string().trim().min(1) }),
    z.tuple([Id]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const [id] = parsed.value.positionals;
  const opened = open(deps, "blocker");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  const { store } = opened;
  try {
    const caller = callerOf(deps.env, store);
    if (!caller.ok) {
      deps.err(`devd blocker: refused: ${caller.error}\n`);
      return EXIT_FAIL;
    }
    const role =
      caller.value.kind === "session" ? store.getSession(caller.value.from)?.role : "owner";
    if (
      role !== "owner" &&
      (!isEmRole(role) || chiefWithoutPowers(role, store.operatorOn, store.isChiefAlone()))
    ) {
      deps.err("devd blocker: refused: only the EM or the owner hands a blocker to the EM\n");
      return EXIT_FAIL;
    }
    const b = store.getBlocker(id);
    if (b === null) {
      deps.err(`devd blocker: refused: no blocker ${id}\n`);
      return EXIT_FAIL;
    }
    if (b.state !== "open" || b.owner !== "owner") {
      deps.err(`devd blocker: refused: blocker ${id} is not open and held by the owner\n`);
      return EXIT_FAIL;
    }
    if (!store.handBlockerToEm(id)) {
      deps.err(`devd blocker: refused: blocker ${id} is not open and held by the owner\n`);
      return EXIT_FAIL;
    }
    store.appendEvent("blocker.handed", {
      blocker: id,
      card: b.card,
      caller: role === "owner" ? "owner" : "em",
      reason: parsed.value.flags.reason,
    });
    deps.out(`blocker ${id} is with the EM\n`);
    return EXIT_OK;
  } finally {
    store.close();
  }
}
