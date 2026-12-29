import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { CardId } from "../core/ids.ts";
import { describeStoreError, type SessionRow, Store } from "../core/store.ts";
import {
  describeCardError,
  isClosedState,
  keyIn,
  listCards,
  openTlConnection,
  selectProject,
} from "../trackers/cards.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { sessionProject } from "./session-project.ts";

/** A card whose Engineer finished and which has not landed. */
export type FinishedCard = {
  readonly id: string;
  /** Epoch ms the Engineer finished; null when the store holds no time. */
  readonly finished_at: number | null;
};

/** An open card of the tracker and the open cards it blocks. */
export type OpenCard = {
  readonly id: string;
  readonly title: string;
  readonly blocks: readonly string[];
};

const RELEASE_TITLE = /^Release (\d+)\.(\d+)\.(\d+)$/;
const RESET_TITLE = "Verify reset on HQ is forwarded and refused";

const versionOf = (title: string): number[] | null => {
  const m = RELEASE_TITLE.exec(title);
  return m === null ? null : [Number(m[1]), Number(m[2]), Number(m[3])];
};

const newer = (a: number[], b: number[]): boolean => {
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
};

/** The ids of the cards that block the newest open release card or the verify-reset card. */
function tierOneIds(open: readonly OpenCard[]): Set<string> {
  let release: { card: OpenCard; version: number[] } | null = null;
  for (const c of open) {
    const version = versionOf(c.title);
    if (version !== null && (release === null || newer(version, release.version)))
      release = { card: c, version };
  }
  const targets = new Set(open.filter((c) => c.title === RESET_TITLE).map((c) => c.id));
  if (release !== null) targets.add(release.card.id);
  const ids = new Set<string>();
  for (const c of open) if (c.blocks.some((b) => targets.has(b))) ids.add(c.id);
  return ids;
}

/**
 * Orders the finished cards for the EM to verify: pinned cards first in pin order, then the
 * cards that block the newest release or the verify-reset card (tier 1), then the cards that
 * block any open card (tier 2), then the rest. Inside a tier the oldest finish comes first; a
 * card with no time sorts last; equal times keep the input order. `open` lists the open cards
 * with the open cards each one blocks.
 */
export function orderVerifyQueue(
  finished: readonly FinishedCard[],
  open: readonly OpenCard[],
  pins: readonly string[],
): FinishedCard[] {
  const one = tierOneIds(open);
  const blockers = new Set(open.filter((c) => c.blocks.length > 0).map((c) => c.id));
  const tier = (c: FinishedCard): number => {
    const pin = pins.indexOf(c.id);
    return pin >= 0 ? -1 : one.has(c.id) ? 1 : blockers.has(c.id) ? 2 : 3;
  };
  return finished
    .map((c, index) => ({ c, index }))
    .sort((a, b) => {
      const ta = tier(a.c);
      const tb = tier(b.c);
      if (ta !== tb) return ta - tb;
      if (ta === -1) return pins.indexOf(a.c.id) - pins.indexOf(b.c.id);
      const fa = a.c.finished_at;
      const fb = b.c.finished_at;
      if (fa !== fb) {
        if (fa === null) return 1;
        if (fb === null) return -1;
        if (fa !== fb) return fa - fb;
      }
      return a.index - b.index;
    })
    .map((x) => x.c);
}

/** The finished, unlanded cards of a project, by card id. */
function finishedCards(store: Store, project: string): FinishedCard[] {
  // The newest Engineer session of a card decides: the card is finished when it ended done.
  const latest = new Map<string, SessionRow>();
  for (const s of store.listSessions())
    if (s.role === "engineer" && s.card_id !== null && s.project === project)
      latest.set(s.card_id, s);
  const exits = new Map<string, number>();
  for (const e of store.eventsOfKind("session.exit"))
    if (typeof e.data.session === "string") exits.set(e.data.session, e.at);
  const finished: FinishedCard[] = [];
  for (const [id, s] of latest) {
    if (s.exit_reason !== "done") continue;
    if (store.getCard(CardId.parse(id))?.merge_time != null) continue;
    finished.push({ id, finished_at: exits.get(s.session_id) ?? null });
  }
  return finished.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const USAGE = "usage: devd verify queue [--project <p>] [--json]\n";

/**
 * `devd verify queue`: lists the finished, unlanded cards in the order the EM verifies them.
 * It reads the store and the tracker and changes nothing.
 */
export async function verifyQueueCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    { project: { type: "string" }, json: { type: "boolean" } },
    z.strictObject({ project: z.string().min(1).optional(), json: z.boolean().optional() }),
  );
  if (!flags.ok) {
    deps.err(`devd verify queue: ${flags.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { project, json } = flags.value;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd verify queue: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const resolvedProject = sessionProject(config.value, home, deps, project);
    if (resolvedProject.error !== undefined) {
      deps.err(`devd verify queue: ${resolvedProject.error}\n`);
      return EXIT_USAGE;
    }
    const selected = selectProject(config.value, resolvedProject.project);
    if (!selected.ok) {
      deps.err(`devd verify queue: ${describeCardError(selected.error)}\n`);
      return EXIT_USAGE;
    }
    const open = openTlConnection(config.value, selected.value, deps.env, home, deps.tracker);
    if (!open.ok) {
      deps.err(`devd verify queue: ${describeCardError(open.error)}\n`);
      return EXIT_USAGE;
    }
    const listed = await listCards(
      { store: store.value, clock: deps.clock, display: true },
      open.value,
      false,
    );
    if (!listed.ok) {
      deps.err(`devd verify queue: ${describeCardError(listed.error)}\n`);
      return EXIT_FAIL;
    }
    const openCards: OpenCard[] = listed.value
      .filter((c) => !isClosedState(open.value, { name: c.state }))
      .map((c) => ({
        id: keyIn(open.value, c.id),
        title: c.title,
        blocks: c.blocks.filter((b) => b.open).map((b) => keyIn(open.value, b.id)),
      }));
    const finished = finishedCards(store.value, selected.value);
    const ordered = orderVerifyQueue(
      finished,
      openCards,
      store.value.pinnedCards(selected.value).map((p) => keyIn(open.value, p)),
    );
    if (json) deps.out(`${JSON.stringify(ordered)}\n`);
    else deps.out(ordered.map((c) => `${c.id}\n`).join(""));
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}
