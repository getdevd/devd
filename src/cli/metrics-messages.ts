/**
 * `devd metrics messages`: how many messages devd's own code sent in a window, by kind and by
 * the role of the recipient, and how many messages have no kind, by the role of the sender.
 * It reads the store only.
 */

import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { MessageKind } from "../core/message-kinds.ts";
import { isOwnerClass, KIND_ROUTE } from "../core/message-routes.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { parseUtc } from "./metrics-fleet.ts";

const Flags = z.strictObject({
  since: z.string().optional(),
  until: z.string().optional(),
  json: z.boolean().optional(),
  "route-check": z.boolean().optional(),
});

/** The role an address stands for: `em`, `tl`, `engineer`, `owner`; a session id by its row; else `other`. */
export function roleOf(store: Store, addr: string): string {
  const bare = addr.startsWith("auto:") ? addr.slice(5) : addr;
  if (bare === "em" || bare === "owner") return bare;
  if (bare.startsWith("tl:")) return "tl";
  if (bare.startsWith("eng:")) return "engineer";
  return store.getSession(bare)?.role ?? "other";
}

type MessageCounts = {
  readonly since: string;
  readonly until: string;
  readonly kinds: { kind: string; recipient_role: string; count: number; quiet: number }[];
  readonly no_kind: { sender_role: string; count: number }[];
};

/** The counts of the window: per kind and recipient role, and per sender role with no kind. */
function countMessages(store: Store, since: number, until: number): MessageCounts {
  const kinds = new Map<string, { n: number; quiet: number }>();
  const bare = new Map<string, number>();
  for (const r of store.messageCountsIn(since, until)) {
    if (r.tag === null) {
      const role = roleOf(store, r.from_addr);
      bare.set(role, (bare.get(role) ?? 0) + r.n);
    } else {
      const key = JSON.stringify([r.tag, roleOf(store, r.to_addr)]);
      const seen = kinds.get(key) ?? { n: 0, quiet: 0 };
      kinds.set(key, { n: seen.n + r.n, quiet: seen.quiet + r.quiet });
    }
  }
  return {
    since: new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    kinds: [...kinds]
      .map(([key, { n: count, quiet }]) => {
        const [kind, recipient_role] = z.tuple([z.string(), z.string()]).parse(JSON.parse(key));
        return { kind, recipient_role, count, quiet };
      })
      .sort(
        (a, b) => a.kind.localeCompare(b.kind) || a.recipient_role.localeCompare(b.recipient_role),
      ),
    no_kind: [...bare]
      .map(([sender_role, count]) => ({ sender_role, count }))
      .sort((a, b) => a.sender_role.localeCompare(b.sender_role)),
  };
}

function render(c: MessageCounts): string {
  const lines = [`messages ${c.since} to ${c.until}`];
  for (const k of c.kinds)
    lines.push(`${k.kind} to ${k.recipient_role}: ${k.count} (${k.quiet} quiet)`);
  for (const n of c.no_kind) lines.push(`no kind from ${n.sender_role}: ${n.count}`);
  return `${lines.join("\n")}\n`;
}

/** The checks of `--route-check`, in print order. */
const RouteCheck = z.enum([
  "has-kind",
  "owner-row-at-em",
  "record-is-quiet",
  "lead-kind-at-team-lead",
  "parent-kind-at-em-or-operator",
]);
type RouteCheck = z.infer<typeof RouteCheck>;

type RouteCheckResult = {
  readonly since: string;
  readonly until: string;
  readonly total: number;
  readonly failed: Readonly<Record<RouteCheck, readonly number[]>>;
};

/**
 * Checks each row stored in `[since, until)` against the route table and its own stored fields.
 * It never calls the store's routing function: a bug in that function must not hide itself.
 * A kind of handler `sender-chosen` is not checked for its recipient. Where the operator split
 * is switched, a waiting row moves between the EM and the operator, so either is right.
 */
export function routeCheck(store: Store, since: number, until: number): RouteCheckResult {
  const failed: Record<RouteCheck, number[]> = {
    "has-kind": [],
    "owner-row-at-em": [],
    "record-is-quiet": [],
    "lead-kind-at-team-lead": [],
    "parent-kind-at-em-or-operator": [],
  };
  const rows = store.routeRowsIn(since, until);
  for (const r of rows) for (const check of failedChecks(store, r)) failed[check].push(r.id);
  return {
    since: new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    total: rows.length,
    failed,
  };
}

type RouteRow = ReturnType<Store["routeRowsIn"]>[number];

/** Where a stored recipient stands: the EM, the operator or a team lead. */
function standing(store: Store, to: string): { em: boolean; ops: boolean; lead: boolean } {
  const bare = to.startsWith("auto:") ? to.slice(5) : to;
  const role = store.getSession(bare)?.role;
  return {
    em: bare === "em" || role === "em",
    ops: bare === "ops" || role === "operator",
    lead: bare.startsWith("tl:") || role === "tl",
  };
}

/** The checks that one stored row fails; a row with no kind fails only the first. */
function failedChecks(store: Store, r: RouteRow): RouteCheck[] {
  const kind = MessageKind.safeParse(r.kind);
  if (!kind.success) return ["has-kind"];
  const at = standing(store, r.to_addr);
  const { handler } = KIND_ROUTE[kind.data];
  const parent = handler === "ops" || handler === "em";
  const toOwnerAsk = r.type === "ask" && r.to_addr === "owner";
  const failed: RouteCheck[] = [];
  if ((isOwnerClass(r.class) || r.must_clear) && !at.em) failed.push("owner-row-at-em");
  if (handler === "none" && !(r.quiet && r.acked)) failed.push("record-is-quiet");
  if (handler === "lead" && !at.lead) failed.push("lead-kind-at-team-lead");
  if (parent && !(at.em || at.ops || toOwnerAsk)) failed.push("parent-kind-at-em-or-operator");
  return failed;
}

function renderRouteCheck(c: RouteCheckResult): string {
  const lines = [`route check ${c.since} to ${c.until}`, `rows checked: ${c.total}`];
  for (const name of RouteCheck.options) {
    const ids = c.failed[name];
    lines.push(
      `${name}: ${ids.length === 0 ? "0 failed" : `${ids.length} failed: ${ids.join(", ")}`}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** The window of the flags: `--route-check` leaves `--until` out to mean now. */
function windowOf(
  flags: z.infer<typeof Flags>,
  now: number,
): { since: number; until: number } | null {
  const since = flags.since === undefined ? null : parseUtc(flags.since);
  const open = flags["route-check"] === true;
  const until = flags.until === undefined ? (open ? now + 1 : null) : parseUtc(flags.until);
  return since === null || until === null || until <= since ? null : { since, until };
}

/** Prints the counts of the window, or its route check; the exit code. */
function report(
  store: Store,
  window: { since: number; until: number },
  flags: z.infer<typeof Flags>,
  deps: CliDeps,
): number {
  const json = flags.json === true;
  if (flags["route-check"] !== true) {
    const counts = countMessages(store, window.since, window.until);
    deps.out(json ? `${JSON.stringify(counts, null, 2)}\n` : render(counts));
    return EXIT_OK;
  }
  const result = routeCheck(store, window.since, window.until);
  deps.out(json ? `${JSON.stringify(result, null, 2)}\n` : renderRouteCheck(result));
  return Object.values(result.failed).some((ids) => ids.length > 0) ? EXIT_FAIL : EXIT_OK;
}

/**
 * `devd metrics messages --since <UTC> --until <UTC> [--json]`, or with `--route-check`, the
 * check of each row since `--since` (`--until` is then optional and defaults to now).
 */
export function metricsMessagesCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(
    args,
    {
      since: { type: "string" },
      until: { type: "string" },
      json: { type: "boolean" },
      "route-check": { type: "boolean" },
    },
    Flags,
  );
  const window = flags.ok ? windowOf(flags.value, deps.clock.now()) : null;
  if (!flags.ok || window === null) {
    deps.err(
      "devd metrics messages: --since and --until take UTC times like 2026-12-04T16:39:00Z, and --until is after --since\n",
    );
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openReadOnly(config.value.db_path ?? join(home, "devd.db"), deps.clock);
  if (!store.ok) {
    deps.err(`devd metrics messages: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    return report(store.value, window, flags.value, deps);
  } finally {
    store.value.close();
  }
}
