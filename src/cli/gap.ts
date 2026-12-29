import { z } from "zod";
import {
  ADDED,
  GAP_KINDS,
  gapMerges,
  MAX_RESOURCE_CHARS,
  MERGED,
  mergeRefusal,
  RESOURCE_NAME,
  recordAnswer,
  removeRefusal,
  removeResource,
  UNMERGED,
} from "../core/gap.ts";
import { chiefWithoutPowers, mayActAs } from "../core/role-rank.ts";
import type { GapRow, Store } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import { gapMeasures, measureLines } from "../metrics/gap-measures.ts";
import { fixCardOf } from "../tick/gap.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { open } from "./message-delivery.ts";
import { ownerPromptLink, viaHq } from "./messages.ts";

const USAGE = `usage: devd gap list
       devd gap resource add <kind> <name> [--project NAME]
       devd gap resource list [--project NAME]
       devd gap resource remove <kind> <name> [--project NAME] [--reason TEXT]
       devd gap resource merge <kind> <from> <into> [--project NAME] [--reason TEXT]
       devd gap resource unmerge <kind> <from> [--project NAME]
       devd gap measures [--days N]
       devd gap approve <id> [--owner-prompt <prompt-id>]
       devd gap decline <id> --reason <text> [--owner-prompt <prompt-id>]
       devd gap fix <id> <card>

  list      each gap with its state, cards and fix cards
  resource  adds a resource name to the list of a kind; prints the names that exist first.
            kinds: ${GAP_KINDS.join(", ")}. A name is lower case words joined by hyphens.
            merge: <from> is the same cause as <into>; both must be listed. unmerge undoes it.
            list prints one line "<kind> <name>" per row. remove deletes a row that nothing names;
            an EM, TL or the owner may remove any row, a session only a row it added or a legacy one.
  measures  three lines: requests raised to the owner, those that repeated an open cause with no
            report, and fixes that reopened; the window is the last N days (default 7)
  approve   the EM records the owner's yes and devd tells the EM to create the fix card
  decline   the EM records the owner's no and the reason
            An EM session must pass --owner-prompt: the owner's prompt after the latest report.
  fix       the EM stores the fix card of the newest approval
`;

const Id = z.string().regex(/^\d+$/, "the gap id is a number").transform(Number);

type Run = {
  store: Store;
  by: string;
  project: string;
  session: boolean;
  role: string | null;
};

function usage(deps: CliDeps, why: string): number {
  deps.err(`devd gap: ${why}\n${USAGE}`);
  return EXIT_USAGE;
}

/** Runs `body` with the store and the caller; `em` limits the call to the EM and the owner. */
function withCaller(deps: CliDeps, em: boolean, body: (r: Run) => number): number {
  const opened = open(deps, "gap");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  try {
    const caller = callerOf(deps.env, opened.store);
    if (!caller.ok) {
      deps.err(`devd gap: refused: ${caller.error}\n`);
      return EXIT_FAIL;
    }
    const row = caller.value.kind === "session" ? opened.store.getSession(caller.value.from) : null;
    if (
      em &&
      caller.value.kind === "session" &&
      (!mayActAs(row?.role, "em") ||
        chiefWithoutPowers(row?.role, opened.store.operatorOn, opened.store.isChiefAlone()))
    ) {
      deps.err("devd gap: refused: only the EM or the owner may do this\n");
      return EXIT_FAIL;
    }
    return body({
      store: opened.store,
      by: caller.value.from,
      project: row?.project ?? "",
      session: caller.value.kind === "session",
      role: row?.role ?? null,
    });
  } finally {
    opened.store.close();
  }
}

function resourceAdd(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { project: { type: "string" } },
    z.strictObject({ project: z.string().min(1).optional() }),
    z.tuple([z.literal("add"), z.string(), z.string()]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const [, kind, name] = parsed.value.positionals;
  if (!GAP_KINDS.includes(kind))
    return usage(deps, `kind "${kind}" is not one of ${GAP_KINDS.join(", ")}`);
  if (!RESOURCE_NAME.test(name))
    return usage(deps, `name "${name}" must be lower case words joined by hyphens`);
  if (name.length > MAX_RESOURCE_CHARS)
    return usage(
      deps,
      `name "${name.slice(0, 20)}..." is longer than ${MAX_RESOURCE_CHARS} characters`,
    );
  return withCaller(deps, false, ({ store, by, project }) => {
    const at = parsed.value.flags.project ?? project;
    const names = store.gapResources(at, kind);
    deps.out(`${kind} names: ${names.length === 0 ? "none" : names.join(", ")}\n`);
    store.atomicallyNow(() => {
      if (store.addGapResource(at, kind, name))
        store.appendEvent(ADDED, { project: at, kind, name, session: by });
    });
    deps.out(`${kind} name ${name} is listed\n`);
    return EXIT_OK;
  });
}

function resourceMerge(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { project: { type: "string" }, reason: { type: "string" } },
    z.strictObject({ project: z.string().min(1).optional(), reason: z.string().trim().optional() }),
    z.tuple([z.literal("merge"), z.string(), z.string(), z.string()]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const [, kind, from, into] = parsed.value.positionals;
  return withCaller(deps, false, ({ store, by, project }) => {
    const at = parsed.value.flags.project ?? project;
    return store.atomicallyNow(() => {
      const refusal = mergeRefusal(store, at, kind, from, into);
      if (refusal !== null) {
        deps.err(`devd gap: refused: ${refusal}\n`);
        return EXIT_FAIL;
      }
      store.appendEvent(MERGED, {
        project: at,
        kind,
        from,
        into,
        by,
        reason: parsed.value.flags.reason ?? "",
      });
      deps.out(`${kind} name ${from} now counts as ${into}\n`);
      return EXIT_OK;
    });
  });
}

function resourceUnmerge(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { project: { type: "string" } },
    z.strictObject({ project: z.string().min(1).optional() }),
    z.tuple([z.literal("unmerge"), z.string(), z.string()]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const [, kind, from] = parsed.value.positionals;
  return withCaller(deps, false, ({ store, by, project }) => {
    const at = parsed.value.flags.project ?? project;
    return store.atomicallyNow(() => {
      const into = gapMerges(store).get(`${at}\n${kind}\n${from}`);
      if (into === undefined) {
        deps.err(`devd gap: refused: ${from} is not merged for ${kind}\n`);
        return EXIT_FAIL;
      }
      store.appendEvent(UNMERGED, { project: at, kind, from, into, by });
      deps.out(`${kind} name ${from} no longer counts as ${into}\n`);
      return EXIT_OK;
    });
  });
}

function resourceList(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { project: { type: "string" } },
    z.strictObject({ project: z.string().min(1).optional() }),
    z.tuple([z.literal("list")]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  return withCaller(deps, false, ({ store, project }) => {
    const at = parsed.value.flags.project ?? project;
    for (const r of store.allGapResources())
      if (r.project === at) deps.out(`${r.kind} ${r.name}\n`);
    return EXIT_OK;
  });
}

function resourceRemove(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { project: { type: "string" }, reason: { type: "string" } },
    z.strictObject({ project: z.string().min(1).optional(), reason: z.string().trim().optional() }),
    z.tuple([z.literal("remove"), z.string(), z.string()]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const [, kind, name] = parsed.value.positionals;
  return withCaller(deps, false, ({ store, by, project, session, role }) => {
    const at = parsed.value.flags.project ?? project;
    return store.atomicallyNow(() => {
      const target = { project: at, kind, name };
      const why = removeRefusal(store, target, session && !mayActAs(role, "tl") ? by : null);
      if (why !== null) {
        deps.err(`devd gap: refused: ${why}\n`);
        return EXIT_FAIL;
      }
      removeResource(store, target, by, parsed.value.flags.reason ?? "");
      deps.out(`${kind} name ${name} is removed\n`);
      return EXIT_OK;
    });
  });
}

function resource(args: readonly string[], deps: CliDeps): number {
  if (args[0] === "list") return resourceList(args, deps);
  if (args[0] === "remove") return resourceRemove(args, deps);
  if (args[0] === "merge") return resourceMerge(args, deps);
  if (args[0] === "unmerge") return resourceUnmerge(args, deps);
  return resourceAdd(args, deps);
}

function measures(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { days: { type: "string" } },
    z.strictObject({
      days: z
        .string()
        .regex(/^[1-9][0-9]*$/, "--days is a whole number of days")
        .transform(Number)
        .optional(),
    }),
    z.tuple([z.literal("measures")]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  return withCaller(deps, false, ({ store }) => {
    const m = gapMeasures(store, deps.clock.now(), parsed.value.flags.days ?? 7);
    deps.out(`${measureLines(m).join("\n")}\n`);
    return EXIT_OK;
  });
}

function list(deps: CliDeps): number {
  return withCaller(deps, false, ({ store }) => {
    const gaps = store.listGaps();
    if (gaps.length === 0) {
      deps.out("no gaps\n");
      return EXIT_OK;
    }
    const rows = gaps.map((g) => {
      const fixes = store
        .gapChanges(g.id)
        .flatMap((c) => (c.change === "fix-card" ? [String(c.detail.card)] : []));
      return `${g.id}\t${g.state}\t${g.project}\t${g.cause_kind}\t${g.resource}\t${g.cards.join(",")}\t${fixes.join(",")}`;
    });
    deps.out(`ID\tSTATE\tPROJECT\tKIND\tRESOURCE\tCARDS\tFIX\n${rows.join("\n")}\n`);
    return EXIT_OK;
  });
}

/** The prompt id that backs an EM session's answer, or "refused" after the refusal is printed. */
function ownerPromptFor(
  store: Store,
  gap: GapRow,
  deps: CliDeps,
  asked: number | undefined,
  by: string | null,
): number | null | "refused" {
  if (by === null) return null;
  const link = ownerPromptLink(deps.env, asked, by);
  const refusal = typeof link === "string" ? link : promptRefusal(store, gap, asked, by);
  if (refusal === null) return asked ?? null;
  deps.err(`devd gap: refused: ${refusal}\n`);
  return "refused";
}

const ANSWERABLE = new Set(["reported", "declined", "reopened"]);

/**
 * The refusal when an owner prompt does not back an EM session's answer, else null. The prompt
 * must be a row of this session and be written after the latest report of the gap.
 */
function promptRefusal(
  store: Store,
  gap: GapRow,
  prompt: number | undefined,
  by: string,
): string | null {
  const need = `an EM session needs --owner-prompt <prompt-id>: the owner's reply to the report of gap ${gap.id}`;
  if (prompt === undefined) return need;
  const row = store.getOwnerPrompt(prompt);
  if (row === null || row.session_id !== by)
    return `no owner prompt ${prompt} in your session; ${need}`;
  const sent = store.gapChanges(gap.id).findLast((c) => c.change === "report")?.at ?? 0;
  if (row.at <= sent)
    return `owner prompt ${prompt} was written before the latest report of gap ${gap.id}; ${need}`;
  const held = store
    .gapChanges()
    .find((c) => c.change === "answer" && c.gap_id !== gap.id && c.detail.owner_prompt === prompt);
  if (held !== undefined)
    return `owner prompt ${prompt} already answers gap ${held.gap_id}; one prompt answers one gap; ${need}`;
  return null;
}

function answer(verb: "approve" | "decline", args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { reason: { type: "string" }, "owner-prompt": { type: "string" } },
    z.strictObject({
      ...(verb === "decline" ? { reason: z.string().trim().min(1) } : {}),
      "owner-prompt": z
        .string()
        .regex(/^[1-9][0-9]*$/, "an owner prompt id is a whole number")
        .transform(Number)
        .optional(),
    }),
    z.tuple([Id]),
  );
  if (!parsed.ok) return usage(deps, parsed.error);
  const [id] = parsed.value.positionals;
  return withCaller(deps, true, ({ store, by, session }) =>
    // One write transaction: of two overlapping answers only the first finds the gap waiting,
    // and the answer, the new state and the message to the EM are stored together or not at all.
    store.atomicallyNow(() => {
      const gap = store.listGaps().find((g) => g.id === id);
      if (gap === undefined || !ANSWERABLE.has(gap.state)) {
        deps.err(`devd gap: no gap ${id} that waits for an answer\n`);
        return EXIT_FAIL;
      }
      const checked = session
        ? ownerPromptFor(store, gap, deps, parsed.value.flags["owner-prompt"], by)
        : null;
      if (checked === "refused") return EXIT_FAIL;
      const prompt = checked;
      const reason = String(parsed.value.flags.reason ?? "");
      const change = recordAnswer(store, gap, verb, by, reason, prompt);
      deps.out(
        `gap ${gap.id} is ${verb === "approve" ? "approved" : "declined"} (change ${change})\n`,
      );
      return EXIT_OK;
    }),
  );
}

function fix(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(args, {}, z.strictObject({}), z.tuple([Id, z.string().min(1)]));
  if (!parsed.ok) return usage(deps, parsed.error);
  const [id, card] = parsed.value.positionals;
  return withCaller(deps, true, ({ store, by }) =>
    store.atomicallyNow(() => {
      const gap = store.listGaps().find((g) => g.id === id);
      const approval =
        gap === undefined
          ? undefined
          : store
              .gapChanges(id)
              .findLast((c) => c.change === "answer" && c.detail.answer === "approve");
      if (gap === undefined || gap.state !== "approved" || approval === undefined) {
        deps.err(`devd gap: gap ${id} is not approved\n`);
        return EXIT_FAIL;
      }
      if (fixCardOf(store, gap, approval.id) !== undefined) {
        deps.err(`devd gap: the newest approval of gap ${id} has a fix card\n`);
        return EXIT_FAIL;
      }
      const used = store
        .gapChanges(id)
        .some((c) => c.change === "fix-card" && c.detail.card === card);
      if (used) {
        deps.err(`devd gap: ${card} is the fix card of an earlier approval of gap ${id}\n`);
        return EXIT_FAIL;
      }
      store.addGapChange(id, "fix-card", by, { approval: approval.id, card });
      deps.out(`gap ${id}: fix card ${card} is stored\n`);
      return EXIT_OK;
    }),
  );
}

function gapLocal(args: readonly string[], deps: CliDeps): number {
  const [sub, ...rest] = args;
  if (sub === "list") return list(deps);
  if (sub === "measures") return measures(args, deps);
  if (sub === "resource") return resource(rest, deps);
  if (sub === "approve" || sub === "decline") return answer(sub, rest, deps);
  if (sub === "fix") return fix(rest, deps);
  return usage(deps, "expected list, measures, resource, approve, decline or fix");
}

/** `devd gap list|resource|approve|decline|fix`. */
export const gapCommand = viaHq("gap", gapLocal);
