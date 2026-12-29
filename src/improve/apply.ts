import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { acquireLock, describeLockError } from "../core/locks.ts";
import { type Proposal, ProposalError, type ProposalStore } from "./store.ts";

/** How long a run waits for another run of `apply` to finish: it holds the lock while it files. */
const LOCK_TIMEOUT_MS = 120_000;

/**
 * One proposal's filing. `startedAt` is set before the tracker is called, `card` once the
 * tracker made it, `todo` once it is in Todo.
 */
const Entry = z.strictObject({
  startedAt: z.number().int(),
  card: z.string().min(1).optional(),
  todo: z.literal(true).optional(),
});
export type Entry = z.infer<typeof Entry>;
const Links = z.record(z.string(), Entry);

/** The card an `apply` filed for each proposal, in one file next to the proposals. */
export class LinkLedger {
  readonly #dir: string;
  readonly #clock: Clock;

  constructor(dir: string, clock: Clock) {
    this.#dir = dir;
    this.#clock = clock;
  }

  get #path(): string {
    return join(this.#dir, "links.json");
  }

  #read(): Record<string, Entry> {
    let text: string;
    try {
      text = readFileSync(this.#path, "utf8");
    } catch {
      return {};
    }
    const parsed = Links.safeParse(JSON.parse(text));
    if (!parsed.success) throw new ProposalError(`${this.#path} is not a valid link file`);
    return parsed.data;
  }

  /** The filing of the proposal, or null. */
  get(id: string): Entry | null {
    return this.#read()[id] ?? null;
  }

  /** Writes the file to disk, then renames it, then syncs the directory. */
  #write(links: Record<string, Entry>): void {
    const tmp = join(this.#dir, `.links.${crypto.randomUUID()}.tmp`);
    const fd = openSync(tmp, "w");
    try {
      writeSync(fd, `${JSON.stringify(links, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.#path);
    const dirFd = openSync(this.#dir, "r");
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  }

  /** Runs `run` while no other process changes the links. */
  async locked<T>(run: (links: Ledger) => Promise<T>): Promise<T> {
    mkdirSync(this.#dir, { recursive: true });
    const lock = await acquireLock(
      join(this.#dir, "links.lock"),
      { timeoutMs: LOCK_TIMEOUT_MS },
      { clock: this.#clock, label: "improve-apply" },
    );
    if (!lock.ok) throw new ProposalError(describeLockError(lock.error));
    try {
      return await run({
        get: (id) => this.get(id),
        set: (id, entry) => this.#write({ ...this.#read(), [id]: entry }),
      });
    } finally {
      lock.value.release();
    }
  }
}

/** The links as a run holds them under the lock. */
type Ledger = { get(id: string): Entry | null; set(id: string, entry: Entry): void };

/** The tracker calls `apply` makes. */
export type ApplyPorts = {
  /** The card an earlier, cut-off run filed for this title and text, or null. */
  readonly find: (title: string, body: string) => Promise<string | null>;
  /** Files a card and returns its id. */
  readonly file: (title: string, body: string) => Promise<string>;
  /** Moves the card to Todo, not to ready. */
  readonly toTodo: (card: string) => Promise<void>;
};

/** The card text: the goal, then the numbered acceptance criteria. */
function proposalBody(p: Proposal): string {
  return [
    "## Goal",
    "",
    p.goal,
    "",
    "## Acceptance criteria",
    "",
    ...p.criteria.map((c) => `${c.n}. ${c.text}`),
    "",
    `Source: improvement proposal ${p.id}`,
  ].join("\n");
}

/** Why the proposal may not become a card yet, or null. */
function refusal(p: Proposal): string | null {
  if (p.approval === undefined) return `proposal ${p.id} has no recorded approval`;
  if (p.changesSetting && p.replayReport === undefined) {
    return `proposal ${p.id} changes a setting and has no replay report`;
  }
  return null;
}

/**
 * Files the card for an approved proposal, once. The link is stored before the card moves
 * to Todo and before the caller prints, and the ledger lock is held from the first read of
 * the link to its write, so a second or a concurrent run finds the link and files nothing. A run that finds the link
 * without the Todo move makes that move.
 */
export async function applyProposal(
  store: ProposalStore,
  links: LinkLedger,
  id: string,
  ports: ApplyPorts,
  now: () => number,
): Promise<{ card: string; created: boolean }> {
  const proposal = store.get(id);
  if (proposal === null) throw new ProposalError(`proposal ${id} not found`);
  const refused = refusal(proposal);
  if (refused !== null) throw new ProposalError(refused);
  const body = proposalBody(proposal);
  return links.locked(async (ledger) => {
    const known = ledger.get(id);
    let entry: Entry = known ?? { startedAt: now() };
    let created = false;
    if (entry.card === undefined) {
      const filed = await fileCard(ledger, id, proposal.title, body, entry, known !== null, ports);
      entry = filed.entry;
      created = filed.created;
    }
    if (entry.todo === undefined) {
      await moveToTodo(ports, id, entry.card);
      ledger.set(id, { ...entry, todo: true });
    }
    return { card: entry.card ?? "", created };
  });
}

/** Files the card, or adopts the one a cut-off run left, and stores the link. */
async function fileCard(
  ledger: Ledger,
  id: string,
  title: string,
  body: string,
  start: Entry,
  cutOff: boolean,
  ports: ApplyPorts,
): Promise<{ entry: Entry; created: boolean }> {
  // A run that stopped after the tracker made the card and before the link was written
  // left a card that carries this proposal's text: adopt it.
  let card = cutOff ? await ports.find(title, body) : null;
  const created = card === null;
  if (card === null) {
    if (!cutOff) ledger.set(id, start);
    card = await ports.file(title, body);
  }
  const entry = { ...start, card };
  ledger.set(id, entry);
  return { entry, created };
}

async function moveToTodo(ports: ApplyPorts, id: string, card: string | undefined): Promise<void> {
  if (card === undefined) return;
  try {
    await ports.toTodo(card);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new ProposalError(
      `filed ${card} for ${id} but could not move it to Todo (${why}); run this command again`,
    );
  }
}
