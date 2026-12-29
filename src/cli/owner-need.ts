import { join } from "node:path";
import { z } from "zod";
import { projectNamespace } from "../core/card-namespaces.ts";
import { type Config, chiefAlone, devdHome, HQ_MACHINE, loadConfig } from "../core/config.ts";
import { cardProject, causeRefusal, GAP_KINDS, suppressedNeed } from "../core/gap.ts";
import { cardKey, LinearId, parseCardKey } from "../core/ids.ts";
import {
  addOwnerNeed,
  addSpendNeed,
  closeNeedsOfFinishedCards,
  closeOwnerNeed,
  credentialIsSet,
  kitOwnerNeed,
  meetOwnerNeed,
  meetOwnerNeedByPrompt,
  type OwnerNeed,
  ownerListAsks,
  unmetOwnerNeeds,
} from "../core/owner-need.ts";
import { runCheck } from "../core/owner-need-check.ts";
import { chiefWithoutPowers } from "../core/role-rank.ts";
import type { Store } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { hqCallOf } from "./hq-call.ts";
import { kitEntryFor, kitUseRefusal, projectKit } from "./kit.ts";
import { open } from "./message-delivery.ts";
import { viaHq } from "./messages.ts";

const USAGE = `usage: devd owner-need add <card> "<what>" --kind <kind> --resource <name> [--env NAME | --check "<command>"] [--machine NAME] [--reply <word>]...
                           [--usd <n> --cap <name>]
       devd owner-need met <need-id> [--owner-prompt <prompt-id>]
       devd owner-need close <need-id> --reason <text>
       devd owner-need list [--all]

  add     records an input only the owner can give: a key, a token, a Mac run or a spend yes.
          The card is held and its Engineer is stopped until the need is met. Run it and stop;
          do not ask and wait.
  --kind  the cause: ${GAP_KINDS.join(", ")}
  --resource  the lower case hyphen name of the cause; it must be listed (see \`devd gap resource add\`)
  --env   the variable that meets the need once it is set in the credentials file of the machine
  --check a command that exits 0 when the need is met. devd runs it on the machine of your session,
          each pass, and meets the need when it passes. Give it whenever a command can show the need
          is met. Not with --env or another machine; only from a session.
  --machine  the machine of that file; default ${HQ_MACHINE}
  --usd, --cap  required for kind spend: the USD asked (a number above 0) and the name of the recorded
          cap it is asked under. An ask that the cap's remaining amount for the UTC day covers is
          granted at once by devd; else it goes to the owner.
  --reply a word that counts as the owner's answer in free text (repeatable). Default: yes, no, done,
          accept, redo, approve, reject, grant, skip. The text must name the card id too.
  met     the owner says in chat that the need is met; the EM records it with the prompt id of that
          line (--owner-prompt). A need with no --env and no --check is met only this way.
  close   the EM closes a need it has shown moot; the reason is stored. The TL of the project of
          the card may close a need too (a withdrawal, not a yes of the owner), when the card text
          no longer asks for it: the text changed since the need, and its review is a PASS now.
          A need also closes by itself when its card is Done or Canceled.
  list    each unmet need that devd routes to the owner, with its card, age and machine, oldest first
  --all   list every unmet need, whoever holds it
`;

const MINUTE_MS = 60_000;

/** An age as `3d 4h`, `2h 5m` or `7m`. */
function age(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE_MS);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

const line = (n: OwnerNeed, now: number): string =>
  `${n.id}\t${n.card}\t${age(now - n.at)}\t${n.machine}\t${n.what}${n.env === null ? "" : ` [env ${n.env}]`}`;

const Name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be a variable name");

function usage(deps: CliDeps, why: string): number {
  deps.err(`devd owner-need: ${why}\n${USAGE}`);
  return EXIT_USAGE;
}

/**
 * The machine a need is for. A check runs on the machine of the session that adds it, so it
 * needs a session and no other machine; a need with no check keeps `--machine` or HQ.
 */
function placeOf(
  check: string | undefined,
  flag: string | undefined,
  own: string | null,
): { readonly machine: string; readonly refusal: string | null } {
  if (check === undefined) return { machine: flag ?? HQ_MACHINE, refusal: null };
  if (own === null) return { machine: HQ_MACHINE, refusal: "--check is only for a session" };
  if (flag !== undefined && flag !== own)
    return { machine: own, refusal: `--check runs on your machine ${own}, not ${flag}` };
  return { machine: own, refusal: null };
}

/** The kinds of need that devd can check, so they must say how. */
const CHECKED_KINDS: readonly string[] = ["credential", "test-environment"];

/** The amount of `--usd`: a plain decimal above 0, else null. */
function usdOf(text: string): number | null {
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** The usage error of the flags of `add`, or null. */
function missingFlag(f: {
  kind: string;
  resource: string;
  check?: string | undefined;
  env?: string | undefined;
  usd?: string | undefined;
  cap?: string | undefined;
}): string | null {
  if (f.kind === "") return "--kind is required";
  if (f.resource === "") return "--resource is required";
  if (f.kind !== "spend" && (f.usd !== undefined || f.cap !== undefined))
    return "--usd and --cap are only for --kind spend";
  if (f.kind === "spend") {
    if (f.usd === undefined || f.cap === undefined)
      return "a spend need needs --usd <amount> and --cap <name>, so that devd can check it against the cap";
    if (usdOf(f.usd) === null) return `--usd must be a number above 0, not "${f.usd}"`;
  }
  if (f.check !== undefined && f.env !== undefined)
    return "--check and --env cannot be used together";
  if (CHECKED_KINDS.includes(f.kind) && f.check === undefined && f.env === undefined)
    return `a ${f.kind} need needs --check "<command>" or --env NAME, so that devd can tell when it is met`;
  return null;
}

/** The refusal text of a need that already holds, or null. */
const alreadyMet = (what: string): string => `already-met: ${what}`;

/**
 * The reason an add is refused before it is stored, or null: the flags of the place, a variable
 * of HQ that is set, or a check that exits 0. The check runs here only for a session of HQ; a
 * session of a worker ran it before it forwarded the call.
 */
async function earlyRefusal(
  placed: { readonly machine: string; readonly refusal: string | null },
  flags: { readonly env?: string | undefined; readonly check?: string | undefined },
  own: string | null,
  deps: CliDeps,
): Promise<string | null> {
  if (placed.refusal !== null) return placed.refusal;
  if (
    flags.env !== undefined &&
    placed.machine === HQ_MACHINE &&
    credentialIsSet(flags.env, deps.env)
  )
    return alreadyMet(`${flags.env} is set`);
  if (flags.check === undefined || own !== HQ_MACHINE) return null;
  return (await runCheck(flags.check, deps.clock, deps.exec)).exit === 0
    ? alreadyMet(`${flags.check} exits 0`)
    : null;
}

/** The session id of a session caller, else `owner`. */
const callerName = (c: { kind: string; from: string }): string =>
  c.kind === "session" ? c.from : "owner";

/**
 * Adds a need. One for a resource of a kit is shared: it joins the kit's open need for that
 * resource when there is one, so every card of the kit waits on one ask.
 */
function addOrJoin(
  store: Store,
  need: Parameters<typeof addOwnerNeed>[1],
  shared: { readonly kit: string; readonly resource: string } | null,
): { readonly id: number; readonly joined: boolean } {
  if (shared === null) return { id: addOwnerNeed(store, need), joined: false };
  const open = kitOwnerNeed(store, shared.kit, shared.resource);
  if (open !== undefined) return { id: open.id, joined: true };
  return { id: addOwnerNeed(store, { ...need, ...shared }), joined: false };
}

/** Records the ask of a session and prints its id; an ask for a kit resource may join an open one. */
function recordAsk(
  deps: CliDeps,
  opened: { readonly store: Store; readonly config: Config },
  ask: {
    readonly need: Parameters<typeof addOwnerNeed>[1];
    readonly kit: KitEntry;
    readonly spend: { readonly usd?: string | undefined; readonly cap?: string | undefined };
  },
): void {
  const { need } = ask;
  const usd = ask.spend.usd === undefined ? null : usdOf(ask.spend.usd);
  if (need.kind === "spend" && usd !== null && ask.spend.cap !== undefined) {
    const spent = addSpendNeed(
      opened.store,
      opened.config.spend?.provider_caps,
      { ...need, usd, cap: ask.spend.cap },
      deps.clock.now(),
    );
    deps.out(
      spent.granted
        ? `${spent.line}\n`
        : `owner need ${spent.id} recorded for ${need.card}: ${need.what}\nnot granted: ${spent.why}; the owner is asked\n`,
    );
    return;
  }
  const resource = need.resource ?? "";
  const kitName = resource === "" ? null : projectKit(opened.config, need.project);
  const shared =
    kitName === null ? null : { kit: kitName, resource: ask.kit?.entry.name ?? resource };
  const { id, joined } = addOrJoin(opened.store, need, shared);
  deps.out(
    joined
      ? `owner need ${id} already asks for ${resource} of its kit; it covers ${need.card}\n`
      : `owner need ${id} recorded for ${need.card}: ${need.what}\n`,
  );
}

type KitEntry = ReturnType<typeof kitEntryFor>;

/**
 * What a kit entry says of an ask: a refusal with its `use` line when its check passes on this
 * machine (HQ only; a worker ran it before it forwarded), else the check that the ask carries.
 */
async function kitSay(
  kit: KitEntry,
  own: string | null,
  flags: { readonly check?: string | undefined; readonly env?: string | undefined },
  deps: CliDeps,
): Promise<{ readonly refusal: string | null; readonly check: string | undefined }> {
  const entry = kit?.entry;
  if (kit === null || entry === undefined || entry.check === "")
    return { refusal: null, check: flags.check };
  if (own === HQ_MACHINE && (await runCheck(entry.check, deps.clock, deps.exec)).exit === 0)
    return { refusal: kitUseRefusal(kit.kit, entry), check: flags.check };
  return {
    refusal: null,
    check: flags.check ?? (flags.env === undefined ? entry.check : undefined),
  };
}

async function addNeed(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    {
      env: { type: "string" },
      machine: { type: "string" },
      kind: { type: "string" },
      resource: { type: "string" },
      check: { type: "string" },
      reply: { type: "string", multiple: true },
      usd: { type: "string" },
      cap: { type: "string" },
    },
    z.strictObject({
      usd: z.string().optional(),
      cap: z.string().trim().min(1).optional(),
      reply: z.array(z.string().trim().min(1)).optional(),
      env: Name.optional(),
      check: z.string().trim().min(1).optional(),
      machine: z.string().trim().min(1).optional(),
      kind: z.string().default(""),
      resource: z.string().default(""),
    }),
    z.tuple([z.string().trim().min(1), z.string().trim().min(1)]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const { kind, resource } = parsed.value.flags;
  const opened = open(deps, "owner-need");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  try {
    const caller = callerOf(deps.env, opened.store);
    if (!caller.ok) {
      deps.err(`devd owner-need: refused: ${caller.error}\n`);
      return EXIT_FAIL;
    }
    const by = callerName(caller.value);
    const row = by === "owner" ? null : opened.store.getSession(by);
    const [card, what] = parsed.value.positionals;
    const project = cardProject(opened.store, opened.config, card) ?? row?.project ?? null;
    // A resource of the project's kit is not the owner's to give while the kit reaches it.
    const kit = kitEntryFor(opened.config, deps.env, project, resource);
    const own = row?.machine ?? null;
    const said = await kitSay(kit, own, parsed.value.flags, deps);
    if (said.refusal !== null) {
      deps.err(`devd owner-need: refused: ${said.refusal}\n`);
      return EXIT_FAIL;
    }
    const { check } = said;
    const missing = missingFlag({ ...parsed.value.flags, check });
    if (missing !== null) return usage(deps, missing);
    const placed = placeOf(check, parsed.value.flags.machine, own);
    const early = await earlyRefusal(placed, { ...parsed.value.flags, check }, own, deps);
    if (early !== null) {
      deps.err(`devd owner-need: refused: ${early}\n`);
      return EXIT_FAIL;
    }
    const refusal = causeRefusal(opened.store, project ?? "", { kind, resource });
    if (refusal !== null) return usage(deps, refusal);
    const need = {
      card,
      what,
      env: parsed.value.flags.env ?? null,
      machine: placed.machine,
      project,
      by,
      kind,
      resource,
      ...(check === undefined ? {} : { check }),
      ...(parsed.value.flags.reply === undefined ? {} : { reply: parsed.value.flags.reply }),
    };
    recordAsk(deps, opened, { need, kit, spend: parsed.value.flags });
    return EXIT_OK;
  } finally {
    opened.store.close();
  }
}

function metNeed(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { "owner-prompt": { type: "string" } },
    z.strictObject({ "owner-prompt": z.string().regex(/^\d+$/).transform(Number).optional() }),
    z.tuple([z.string().regex(/^\d+$/, "the need id is a number").transform(Number)]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const opened = open(deps, "owner-need");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  try {
    const caller = callerOf(deps.env, opened.store);
    if (!caller.ok) {
      deps.err(`devd owner-need: refused: ${caller.error}\n`);
      return EXIT_FAIL;
    }
    const [id] = parsed.value.positionals;
    if (caller.value.kind === "session") {
      const prompt = parsed.value.flags["owner-prompt"];
      const role = opened.store.getSession(caller.value.from)?.role;
      const em = role === "em" || role === "operator";
      if (prompt === undefined || !em) {
        deps.err(
          `devd owner-need: refused: only the EM records a need as met, with the owner's prompt: devd owner-need met ${id} --owner-prompt <prompt id>\n`,
        );
        return EXIT_FAIL;
      }
      const refusal = meetOwnerNeedByPrompt(opened.store, id, caller.value.from, prompt);
      if (refusal !== null) {
        deps.err(`devd owner-need: refused: ${refusal}\n`);
        return EXIT_FAIL;
      }
      deps.out(`owner need ${id} is met\n`);
      return EXIT_OK;
    }
    if (!meetOwnerNeed(opened.store, id, "owner")) {
      deps.err(`devd owner-need: no unmet need ${id}\n`);
      return EXIT_FAIL;
    }
    deps.out(`owner need ${id} is met\n`);
    return EXIT_OK;
  } finally {
    opened.store.close();
  }
}

/** The refusal of a tech lead's withdrawal, or null when all of the rules of D2 and D3 hold. */
function withdrawalRefusal(store: Store, config: Config, need: OwnerNeed): string | null {
  const changed =
    "remove the ask from the card with `devd card edit` and pass `devd review spec`; a need that is still needed waits for the owner";
  if (need.kit !== null) return "a need of a test kit can hold several cards; the EM closes it";
  // The reviews are stored under the key of the card; the need may name it by its bare id.
  const namespace = projectNamespace(config, needProject(store, config, need) ?? "");
  const key =
    namespace === undefined ||
    parseCardKey(need.card) !== null ||
    !LinearId.safeParse(need.card).success
      ? need.card
      : cardKey(namespace, need.card);
  const reviews = store.specReviewsForCard(key);
  const newest = reviews.at(-1);
  const before = reviews.findLast((r) => r.at < need.at);
  if (before === undefined) return `the card had no text review before the need: ${changed}`;
  if (!store.specPassed(key) || newest?.verdict !== "PASS" || newest.at <= need.at)
    return `the card text has no passed review since the need: ${changed}`;
  if (newest.draft_sha256 === before.draft_sha256)
    return `the card text is the one that was reviewed before the need: ${changed}`;
  return null;
}

/** The project of a need: the one stored on it, else the project of its card. */
const needProject = (store: Store, config: Config, need: OwnerNeed): string | null =>
  need.project ?? cardProject(store, config, need.card);

/** True when the session is the tech lead of the project that owns the card of the need. */
function leadsNeed(
  store: Store,
  config: Config,
  need: OwnerNeed,
  row: { readonly role: string; readonly project: string | null },
): boolean {
  if (row.role !== "tl" || row.project === null) return false;
  return needProject(store, config, need) === row.project;
}

/** The refusal of a close by a session that is not the EM, or null when it is the withdrawal of a tech lead. */
function tlRefusal(
  store: Store,
  config: Config,
  id: number,
  row: { readonly role: string; readonly project: string | null } | null,
): string | null {
  const need = unmetOwnerNeeds(store).find((n) => n.id === id);
  if (row === null || need === undefined || !leadsNeed(store, config, need, row))
    return "only the EM can close a need; the tech lead of the project of the card may withdraw its own";
  return withdrawalRefusal(store, config, need);
}

function closeNeed(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { reason: { type: "string" } },
    z.strictObject({ reason: z.string().trim().min(1) }),
    z.tuple([z.string().regex(/^\d+$/, "the need id is a number").transform(Number)]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const opened = open(deps, "owner-need");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  try {
    const caller = callerOf(deps.env, opened.store);
    if (!caller.ok) {
      deps.err(`devd owner-need: refused: ${caller.error}\n`);
      return EXIT_FAIL;
    }
    const row = caller.value.kind === "session" ? opened.store.getSession(caller.value.from) : null;
    const [id] = parsed.value.positionals;
    const em =
      row !== null &&
      (row.role === "em" || row.role === "operator") &&
      !chiefWithoutPowers(row.role, opened.store.operatorOn, chiefAlone(opened.config));
    const refusal = em ? null : tlRefusal(opened.store, opened.config, id, row);
    if (refusal !== null) {
      deps.err(`devd owner-need: refused: ${refusal}\n`);
      return EXIT_FAIL;
    }
    const withdrawn = !em;
    if (
      !closeOwnerNeed(opened.store, id, caller.value.from, parsed.value.flags.reason, withdrawn)
    ) {
      deps.err(`devd owner-need: no unmet need ${id}\n`);
      return EXIT_FAIL;
    }
    deps.out(`owner need ${id} is closed\n`);
    return EXIT_OK;
  } finally {
    opened.store.close();
  }
}

function listNeeds(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { all: { type: "boolean" } },
    z.strictObject({ all: z.boolean().optional() }),
    z.tuple([]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const opened = open(deps, "owner-need");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  try {
    closeNeedsOfFinishedCards(opened.store, opened.config);
    const needs = unmetOwnerNeeds(opened.store).filter(
      (n) =>
        parsed.value.flags.all === true ||
        (n.holder === "owner" && !suppressedNeed(opened.store, n)),
    );
    // An ask of a registered kind that the owner holds is listed after the needs, by its blocker.
    const asks = parsed.value.flags.all === true ? [] : ownerListAsks(opened.store);
    if (needs.length === 0 && asks.length === 0) {
      deps.out("no unmet owner needs\n");
      return EXIT_OK;
    }
    const now = deps.clock.now();
    const askLines = asks.map(
      (b) =>
        `ask ${b.cause.replace("ask.", "")}\t${b.card}\t${age(now - b.opened_at)}\t-\t${b.detail}`,
    );
    deps.out(
      `ID\tCARD\tAGE\tMACHINE\tNEED\n${[...needs.map((n) => line(n, now)), ...askLines].join("\n")}\n`,
    );
    return EXIT_OK;
  } finally {
    opened.store.close();
  }
}

function ownerNeedLocal(args: readonly string[], deps: CliDeps): number | Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "add") return addNeed(rest, deps);
  if (sub === "met") return metNeed(rest, deps);
  if (sub === "close") return closeNeed(rest, deps);
  if (sub === "list") return listNeeds(rest, deps);
  return usage(deps, "expected add, met, close or list");
}

/** The command of the `--check` flag of an `add`, or undefined. */
function checkOf(args: readonly string[]): string | undefined {
  for (const [i, a] of args.entries()) {
    if (a === "--check") return args[i + 1];
    if (a.startsWith("--check=")) return a.slice("--check=".length);
  }
  return undefined;
}

/** The value of `--resource` of an `add`. */
function resourceOf(args: readonly string[]): string | undefined {
  for (const [i, a] of args.entries()) {
    if (a === "--resource") return args[i + 1];
    if (a.startsWith("--resource=")) return a.slice("--resource=".length);
  }
  return undefined;
}

/**
 * On a worker: an ask for a resource of a kit it holds. The kit's check runs here; a pass is a
 * refusal that holds the `use` line, and a fail forwards the ask with the entry's check.
 */
async function workerKitCheck(
  args: readonly string[],
  deps: CliDeps,
): Promise<{ refusal?: string; args?: string[] } | null> {
  const resource = resourceOf(args);
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  if (resource === undefined || !config.ok) return null;
  // Only the caller's own project is read: its session sets DEVD_PROJECT.
  const kit = kitEntryFor(config.value, deps.env, deps.env.DEVD_PROJECT ?? null, resource);
  if (kit === null || kit.entry.check === "") return null;
  if ((await runCheck(kit.entry.check, deps.clock, deps.exec)).exit === 0)
    return { refusal: kitUseRefusal(kit.kit, kit.entry) };
  const given =
    checkOf(args) !== undefined || args.some((a) => a === "--env" || a.startsWith("--env="));
  return given ? null : { args: [...args, "--check", kit.entry.check] };
}

const forwardOwnerNeed = viaHq("owner-need", ownerNeedLocal);

/**
 * `devd owner-need add|met|list`. A worker runs the check of an `add` on its own machine
 * before it forwards the call, so a need that already holds is refused and nothing is stored.
 * HQ runs the check of its own sessions in `addNeed`, and never one that a worker ran.
 */
export const ownerNeedCommand = async (args: readonly string[], deps: CliDeps): Promise<number> => {
  const worker = args[0] === "add" && hqCallOf(deps) !== null;
  const viaKit = worker ? await workerKitCheck(args, deps) : null;
  if (viaKit?.refusal !== undefined) {
    deps.err(`devd owner-need: refused: ${viaKit.refusal}\n`);
    return EXIT_FAIL;
  }
  if (viaKit?.args !== undefined) return forwardOwnerNeed(viaKit.args, deps);
  const check = worker ? checkOf(args)?.trim() : undefined;
  if (check !== undefined && check !== "") {
    const outcome = await runCheck(check, deps.clock, deps.exec);
    if (outcome.exit === 0) {
      deps.err(`devd owner-need: refused: ${alreadyMet(`${check} exits 0`)}\n`);
      return EXIT_FAIL;
    }
  }
  return forwardOwnerNeed(args, deps);
};
