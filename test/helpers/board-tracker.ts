import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { LinearId } from "../../src/core/ids.ts";
import { err, ok, type Result } from "../../src/core/result.ts";
import type {
  Tracker,
  TrackerCard,
  TrackerCardDetail,
  TrackerError,
  TrackerState,
} from "../../src/trackers/tracker.ts";

/** The team's states, as the board names them. `Backlog` is the only unstarted one. */
const BOARD_STATES: readonly TrackerState[] = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-ready", name: "Ready", type: "unstarted" },
  { id: "s-progress", name: "In Progress", type: "started" },
  { id: "s-review", name: "In Review", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** One card of the board file. */
export type BoardCard = {
  id: string;
  title: string;
  description: string;
  /** The name of the card's state. */
  state: string;
  project: string;
  comments: string[];
};

const BoardFile = z.object({
  cards: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      description: z.string(),
      state: z.string(),
      project: z.string(),
      comments: z.array(z.string()),
    }),
  ),
});

/** The board file: the cards of a tracker that several processes read and change. */
export type Board = z.infer<typeof BoardFile>;

function readBoard(path: string): Board {
  return BoardFile.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function writeBoard(path: string, board: Board): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(board));
  renameSync(temp, path);
}

/**
 * A tracker whose cards live in a JSON file, so the `devd` commands of a real session
 * (each its own process) and the test see one board. Each call reads and writes the file.
 * A new card gets the next number after the highest card id.
 */
export function boardTracker(path: string): Tracker {
  const stateOf = (name: string): TrackerState => {
    const found = BOARD_STATES.find((s) => s.name === name);
    if (found === undefined) throw new Error(`board: no state named ${name}`);
    return found;
  };
  const viewOf = (c: BoardCard): TrackerCard => ({
    id: LinearId.parse(c.id),
    title: c.title,
    state: stateOf(c.state),
    url: `https://board.test/${c.id}`,
    rank: 0,
    priority: 0,
    blockedBy: [],
    blockersComplete: true,
    milestone: null,
    project: c.project,
    createdAt: 0,
    milestoneOrder: null,
    kind: null,
    projectId: null,
    blocks: [],
    blocksComplete: true,
  });
  const find = (board: Board, id: string) => board.cards.find((c) => c.id === id);
  const missing = (id: LinearId): TrackerError => ({ kind: "not-found", id });
  return {
    async states() {
      return ok([...BOARD_STATES]);
    },
    async projects() {
      return ok([]);
    },
    async milestones() {
      return ok([]);
    },
    async openMilestones() {
      return ok([]);
    },
    async createMilestone() {
      return err({ kind: "request-failed", detail: "the board has no milestones" });
    },
    async updateMilestone() {
      return err({ kind: "request-failed", detail: "the board has no milestones" });
    },
    async card(id): Promise<Result<TrackerCardDetail, TrackerError>> {
      const c = find(readBoard(path), id);
      if (c === undefined) return err(missing(id));
      return ok({
        ...viewOf(c),
        description: c.description,
        comments: [...c.comments],
        commentIds: c.comments.map((_, i) => `${id}#${i + 1}`),
        updatedAt: 0,
      });
    },
    async cardProject() {
      return err({ kind: "request-failed", detail: "the board has no priorities" });
    },
    async document() {
      return err({ kind: "request-failed", detail: "the board has no documents" });
    },
    async hasSubIssues() {
      return ok(false);
    },
    async blockedBy() {
      return err({ kind: "request-failed", detail: "the board has no links" });
    },
    async addBlocks() {
      return err({ kind: "request-failed", detail: "the board has no links" });
    },
    async removeBlocks() {
      return err({ kind: "request-failed", detail: "the board has no links" });
    },
    async setPriority() {
      return err({ kind: "request-failed", detail: "the board has no priorities" });
    },
    async cardsOfProject() {
      return ok([]);
    },
    async cardsInStates(stateIds) {
      const names = BOARD_STATES.filter((s) => stateIds.includes(s.id)).map((s) => s.name);
      return ok(
        readBoard(path)
          .cards.filter((c) => names.includes(c.state))
          .map(viewOf),
      );
    },
    async comment(id, body) {
      const board = readBoard(path);
      const c = find(board, id);
      if (c === undefined) return err(missing(id));
      c.comments.push(body);
      writeBoard(path, board);
      return ok(`${id}#${c.comments.length}`);
    },
    async setState(id, stateId) {
      const board = readBoard(path);
      const c = find(board, id);
      const state = BOARD_STATES.find((s) => s.id === stateId);
      if (c === undefined) return err(missing(id));
      if (state === undefined) return err({ kind: "request-failed", detail: "no such state" });
      c.state = state.name;
      writeBoard(path, board);
      return ok(viewOf(c));
    },
    async setMilestone() {
      return err({ kind: "request-failed", detail: "the board has no milestones" });
    },
    async updateCard(id, input) {
      const board = readBoard(path);
      const c = find(board, id);
      if (c === undefined) return err(missing(id));
      c.description = input.description;
      if (input.title !== undefined) c.title = input.title;
      writeBoard(path, board);
      return ok({ ...viewOf(c), description: c.description });
    },
    async createCard(input) {
      const board = readBoard(path);
      const last = board.cards.reduce(
        (best, c) => {
          const m = /^(.+)-(\d+)$/.exec(c.id);
          return m?.[2] === undefined || Number(m[2]) <= best.n
            ? best
            : { prefix: m[1] ?? "", n: Number(m[2]) };
        },
        { prefix: "", n: 0 },
      );
      if (last.n === 0) return err({ kind: "request-failed", detail: "the board has no card ids" });
      const card: BoardCard = {
        id: `${last.prefix}-${last.n + 1}`,
        title: input.title,
        description: input.description,
        state: "Backlog",
        project: input.project,
        comments: [],
      };
      board.cards.push(card);
      writeBoard(path, board);
      return ok(viewOf(card));
    },
  };
}
