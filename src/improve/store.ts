import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { acquireLock, describeLockError } from "../core/locks.ts";

/** A proposal id: `P-` and a whole number from 1. */
export const ProposalId = z.string().regex(/^P-[1-9][0-9]*$/, "a proposal id looks like P-1");

const Proposal = z.strictObject({
  id: ProposalId,
  title: z.string().min(1),
  goal: z.string().min(1),
  changesSetting: z.boolean(),
  criteria: z
    .array(z.strictObject({ n: z.number().int().positive(), text: z.string().min(1) }))
    .min(1),
  /** Written by `approve` only. `at` is the injected clock's time in ms. */
  approval: z.strictObject({ by: z.string().min(1), at: z.number().int() }).optional(),
  replayReport: z.string().min(1).optional(),
});
export type Proposal = z.infer<typeof Proposal>;

export type NewProposal = {
  readonly title: string;
  readonly goal: string;
  readonly changesSetting: boolean;
  readonly criteria: readonly string[];
};

/** How long a writer waits for the proposals lock. */
const LOCK_TIMEOUT_MS = 10_000;

export class ProposalError extends Error {}

const FILE = /^(P-[1-9][0-9]*)\.json$/;

/** The proposals in one directory: one JSON file each, changed only under a file lock. */
export class ProposalStore {
  readonly #dir: string;
  readonly #clock: Clock;

  constructor(dir: string, clock: Clock) {
    this.#dir = dir;
    this.#clock = clock;
  }

  #path(id: string): string {
    return join(this.#dir, `${id}.json`);
  }

  /** The proposal, or null when it has no file. A file that does not parse is an error. */
  get(id: string): Proposal | null {
    const path = this.#path(id);
    if (!existsSync(path)) return null;
    const parsed = Proposal.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success) throw new ProposalError(`${path} is not a valid proposal`);
    return parsed.data;
  }

  #write(p: Proposal): void {
    const tmp = join(this.#dir, `.${p.id}.${crypto.randomUUID()}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(p, null, 2)}\n`);
    renameSync(tmp, this.#path(p.id));
  }

  async #locked<T>(run: () => T): Promise<T> {
    mkdirSync(this.#dir, { recursive: true });
    const lock = await acquireLock(
      join(this.#dir, ".lock"),
      { timeoutMs: LOCK_TIMEOUT_MS },
      { clock: this.#clock, label: "improve" },
    );
    if (!lock.ok) throw new ProposalError(describeLockError(lock.error));
    try {
      return run();
    } finally {
      lock.value.release();
    }
  }

  /** Writes a new proposal under the next free id. */
  async add(input: NewProposal): Promise<Proposal> {
    const criteria = input.criteria.map((text, i) => ({ n: i + 1, text }));
    if (criteria.length === 0) throw new ProposalError("a proposal needs at least one criterion");
    return this.#locked(() => {
      const taken = readdirSync(this.#dir).flatMap((f) => {
        const m = FILE.exec(f);
        return m?.[1] === undefined ? [] : [Number(m[1].slice(2))];
      });
      const proposal: Proposal = Proposal.parse({
        id: `P-${Math.max(0, ...taken) + 1}`,
        title: input.title,
        goal: input.goal,
        changesSetting: input.changesSetting,
        criteria,
      });
      this.#write(proposal);
      return proposal;
    });
  }

  /** Records the first approval. A later one changes nothing. */
  approve(id: string, by: string): Promise<{ proposal: Proposal; first: boolean }> {
    return this.#update(id, (p) =>
      p.approval === undefined
        ? { proposal: { ...p, approval: { by, at: this.#clock.now() } }, first: true }
        : { proposal: p, first: false },
    );
  }

  attachReport(id: string, path: string): Promise<Proposal> {
    return this.#update(id, (p) => ({ proposal: { ...p, replayReport: path }, first: true })).then(
      (r) => r.proposal,
    );
  }

  /** Reads, changes and writes one proposal under the lock, so no update is lost. */
  async #update(
    id: string,
    change: (p: Proposal) => { proposal: Proposal; first: boolean },
  ): Promise<{ proposal: Proposal; first: boolean }> {
    // An unknown id makes no file, not even the lock.
    if (this.get(id) === null) throw new ProposalError(`proposal ${id} not found`);
    return this.#locked(() => {
      const current = this.get(id);
      if (current === null) throw new ProposalError(`proposal ${id} not found`);
      const res = change(current);
      if (res.proposal !== current) this.#write(res.proposal);
      return res;
    });
  }
}
