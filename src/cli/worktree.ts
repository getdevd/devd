import { z } from "zod";
import { CardRef } from "../core/ids.ts";
import {
  describeRemoveError,
  listWorktrees,
  removeCardWorktree,
  type WorktreeView,
} from "../sessions/worktrees.ts";
import { parseCommand, parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { openSessionDeps } from "./sessions.ts";
import { worktreeSweepCommand } from "./worktree-sweep.ts";

const USAGE = `usage: devd worktree list [--json]
       devd worktree remove <card> [--yes]
       devd worktree sweep --once

  list            each card worktree devd made: card, machine, state (live, blocked,
                  ended, done or missing), age, uncommitted changes and commits not on
                  the default branch
  remove <card>   delete the card's worktree and local branch; refused while its
                  Engineer runs (run devd stop first)
  --machine <alias>  remove the worktree on that worker machine (default hq)
  sweep --once    remove the worktrees of landed cards (devd poll starts it each hour)
  --yes           remove even when uncommitted changes or unmerged commits would be lost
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

const count = (n: number | null) => (n === null ? "-" : String(n));

function table(rows: readonly WorktreeView[]): string {
  const cells = [
    ["CARD", "MACHINE", "STATE", "AGE", "UNCOMMITTED", "UNMERGED", "PATH"],
    ...rows.map((r) => [
      r.card,
      r.machine,
      r.state,
      age(r.age_ms),
      count(r.uncommitted),
      count(r.unmerged_commits),
      r.path,
    ]),
  ];
  const widths = cells[0]?.map((_, i) => Math.max(...cells.map((c) => c[i]?.length ?? 0))) ?? [];
  return cells
    .map((c) => c.map((v, i) => (i === c.length - 1 ? v : v.padEnd(widths[i] ?? 0))).join("  "))
    .join("\n");
}

async function list(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    { json: { type: "boolean" } },
    z.strictObject({ json: z.boolean().optional() }),
  );
  if (!flags.ok) {
    deps.err(`devd worktree list: ${flags.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "worktree");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  try {
    const res = await listWorktrees(opened.value);
    for (const w of res.warnings) deps.err(`devd worktree list: warning: ${w}\n`);
    deps.out(
      flags.value.json === true
        ? `${JSON.stringify({ worktrees: res.rows }, null, 2)}\n`
        : `${table(res.rows)}\n`,
    );
    return EXIT_OK;
  } finally {
    opened.value.store.close();
  }
}

async function remove(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    { yes: { type: "boolean" }, machine: { type: "string" } },
    z.strictObject({ yes: z.boolean().optional(), machine: z.string().min(1).optional() }),
    z.tuple([CardRef]),
  );
  if (!parsed.ok) {
    deps.err(`devd worktree remove: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "worktree");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  const [card] = parsed.value.positionals;
  const machine = parsed.value.flags.machine ?? "hq";
  try {
    const known = Object.keys(opened.value.config?.machines ?? {});
    if (machine !== "hq" && !known.includes(machine)) {
      deps.err(
        `devd worktree remove: unknown machine ${machine}; configured: ${["hq", ...known.filter((k) => k !== "hq")].join(", ")}\n${USAGE}`,
      );
      return EXIT_USAGE;
    }
    const res = await removeCardWorktree(
      card,
      parsed.value.flags.yes === true,
      opened.value,
      machine,
    );
    if (!res.ok) {
      deps.err(`devd worktree remove: ${describeRemoveError(res.error, machine)}\n`);
      return EXIT_FAIL;
    }
    deps.out(`removed ${res.value.path} and branch ${res.value.branch}\n`);
    return EXIT_OK;
  } finally {
    opened.value.store.close();
  }
}

/** `devd worktree list|remove`. */
export async function worktreeCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "list") return list(rest, deps);
  if (sub === "remove") return remove(rest, deps);
  if (sub === "sweep") return worktreeSweepCommand(rest, deps);
  deps.err(USAGE);
  return EXIT_USAGE;
}
